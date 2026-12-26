import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { and, eq, sql } from "drizzle-orm";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import { seedRBAC } from "../db/rbac-seed.js";
import {
  createAwsSigV4AuthStateTransport,
  createInMemoryCloudAuthStateTransport,
  DynamoAuthUnavailableError,
  isDynamoAuthUnavailableError,
  setCloudAuthStateTransportForTests,
  type CloudAuthStateTransport,
  type CloudUserAuthSnapshot,
} from "../lib/aws-dynamodb-auth-state.js";
import {
  backfillCloudAuthStateFromDb,
  recordOwnerLearningActiveMcpGrantInCloud,
  recordOwnerLearningPendingOfferInCloud,
  removeOwnerLearningActiveMcpAccessGrantInCloud,
  syncUserAuthSnapshotToCloud,
} from "../services/auth-state-sync.js";
import { createSessionToken } from "../middleware/auth.js";
import {
  authStateUnavailableResponse,
  createDatabaseWakeController,
  DATABASE_STATE_HEADER,
  databaseWakingResponse,
  isDeferredDatabaseWakePath,
} from "../middleware/database-wake.js";
import { createAuthRoutes } from "../routes/auth.js";
import { createAdminRoutes } from "../routes/admin.js";
import { createMcpOAuthRoutes } from "../routes/mcp-oauth.js";
import { createMcpRoutes } from "../routes/mcp.js";
import { createProfileRoutes } from "../routes/profile.js";
import { createOwnerLearningRoutes } from "../routes/owner-learning.js";
import {
  CURRENT_PRIVACY_VERSION,
  CURRENT_TERMS_VERSION,
  recordCurrentLegalAcceptance,
} from "../services/legal-acceptance.js";
import {
  issueCloudWebSessionRefreshToken,
  issueWebSessionRefreshToken,
  rotateWebSessionRefreshToken,
  WEB_SESSION_REFRESH_COOKIE,
} from "../services/web-session-refresh.js";
import {
  authorizeMcpOAuth,
  exchangeMcpOAuthCode,
  hashOpaqueSecret,
  introspectMcpAccessToken,
  MCP_OAUTH_AUDIENCE,
  MCP_OAUTH_CLIENT_ID,
  MCP_OAUTH_PURPOSE,
  registerMcpOAuthClient,
  revokeMcpOAuthToken,
} from "../services/mcp-oauth.js";
import { banAccountInTransaction, unbanAccountInTransaction } from "../services/account-bans.js";
import { deleteAccount } from "../services/account-deletion.js";
import {
  enqueueAsyncJobWithOutboxFallback,
  flushPendingCloudDispatches,
  setCloudJobTransportForTests,
  setCloudWakeupOutboxStoreForTests,
  type PersistedCloudWakeup,
} from "../services/cloud-job-dispatcher.js";
import { executeAsyncJob, parseAsyncJobEnvelope } from "../services/async-job-runner.js";
import { issueInfluenceSession } from "../services/session-issuance.js";
import { hashAccountEmail } from "../lib/verified-email.js";

const TEST_ORIGIN = "http://127.0.0.1:3000";
const TEST_RESOURCE = `${TEST_ORIGIN}/mcp`;
const TEST_DEPLOY_SHA = "a".repeat(40);
const TEST_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/123456789012/house-async-jobs";

const TEST_AWS_CREDENTIALS = async () => ({
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
});

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function extractRefreshCookie(res: Response): string | null {
  const header = res.headers.get("set-cookie");
  if (!header) return null;
  const match = header.match(new RegExp(`${WEB_SESSION_REFRESH_COOKIE}=([^;]+)`));
  return match?.[1] ?? null;
}

function hasClearedRefreshCookie(res: Response): boolean {
  const header = res.headers.get("set-cookie");
  if (!header) return false;
  return new RegExp(`${WEB_SESSION_REFRESH_COOKIE}=;.*Max-Age=0`, "i").test(header);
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

function makeSnapshot(
  userId: string,
  nowMs: number,
  overrides: Partial<CloudUserAuthSnapshot> = {},
): CloudUserAuthSnapshot {
  return {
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
    ...overrides,
  };
}

function buildZeroDbApp(options: {
  nowMs?: () => number;
  onEnsureReady?: () => Promise<"warm" | "woken">;
  db?: DrizzleDB;
} = {}) {
  const db = options.db ?? makeUnreachableDb();
  let ensureReadyCalls = 0;
  const wakeController = createDatabaseWakeController(
    {
      async execute() {
        ensureReadyCalls += 1;
        if (options.onEnsureReady) {
          await options.onEnsureReady();
        }
        return [{ "?column?": 1 }];
      },
    } as unknown as Pick<DrizzleDB, "execute">,
    {
      enabled: true,
      now: options.nowMs,
      initialDelayMs: 1,
      maxDelayMs: 2,
      maxWaitMs: 5,
      sleep: async () => undefined,
    },
  );

  const ensureReady = () => wakeController.ensureReady();

  const app = new Hono();
  app.onError((error, c) => {
    if (isTransientDatabaseWakeError(error)) {
      wakeController.invalidate();
      return databaseWakingResponse(c, error);
    }
    if (isDynamoAuthUnavailableError(error)) {
      return authStateUnavailableResponse(c, error);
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
  app.route("/", createAdminRoutes(db, {
    ensureDatabaseReady: ensureReady,
  }));

  return {
    app,
    wakeController,
    getEnsureReadyCalls: () => ensureReadyCalls,
  };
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
      "HOUSE_ASYNC_JOBS_QUEUE_URL",
      "HOUSE_AUTH_STATE_TABLE",
      "GIT_SHA",
      "INFLUENCE_DEPLOYMENT_SHA",
    ]) {
      savedEnv[key] = process.env[key];
    }
    delete process.env.HOUSE_AUTH_STATE_TABLE;
    process.env.JWT_SECRET = "test-cloud-auth-secret-minimum-32-chars!!";
    process.env.PUBLIC_URL = TEST_ORIGIN;
    process.env.WEB_BASE_URL = TEST_ORIGIN;
    process.env.MCP_OAUTH_RESOURCE_URI = TEST_RESOURCE;
    process.env.INFLUENCE_MCP_INTROSPECTION_SECRET = "introspect-secret-test-value";
    process.env.GIT_SHA = TEST_DEPLOY_SHA;
    process.env.INFLUENCE_DEPLOYMENT_SHA = TEST_DEPLOY_SHA;
  });

  afterEach(() => {
    setCloudAuthStateTransportForTests(null);
    setCloudJobTransportForTests(null);
    setCloudWakeupOutboxStoreForTests(null);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("defers auth and MCP routes in database-wake middleware when cloud auth state is active", () => {
    const transport = createInMemoryCloudAuthStateTransport();
    setCloudAuthStateTransportForTests(transport);

    expect(isDeferredDatabaseWakePath("/api/auth/me", null, "GET", true)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/admin/puzzler/access", null, "GET", true)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/admin/puzzler/access", null, "POST", true)).toBe(false);
    expect(isDeferredDatabaseWakePath("/api/admin/users", null, "GET", true)).toBe(false);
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

  test("full MCP OAuth + /mcp handshake + discovery + static resources/tools + refresh + reuse kill + explicit revoke execute with 0 DB queries", async () => {
    let nowMs = Date.now();
    const transport = createInMemoryCloudAuthStateTransport({ nowMs: () => nowMs });
    setCloudAuthStateTransportForTests(transport);
    await transport.markSeeded(nowMs);

    const userId = "user-zero-wake-mcp";
    await transport.putUserSnapshot(makeSnapshot(userId, nowMs));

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

    const issueGrant = async (scope = "agents:read games:read producer") => {
      const approveRes = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sessionJwt}`,
        },
        body: JSON.stringify({
          ...baseAuthReq,
          decision: "approve",
          selected_scope: scope,
        }),
      });
      expect(approveRes.status).toBe(200);
      const authCode = new URL((await approveRes.json() as { redirectTo: string }).redirectTo)
        .searchParams.get("code")!;
      expect(authCode).toBeTruthy();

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
      return {
        authCode,
        ...(await tokenRes.json() as { access_token: string; refresh_token: string }),
      };
    };

    // 2. OAuth authorize inspect (0 DB)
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
    expect((await inspectRes.json() as { hasProducerRole: boolean }).hasProducerRole).toBe(true);

    // 3. Approve + exchange + single-use code replay check (0 DB)
    const grant1 = await issueGrant();
    const replayCodeRes = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: grant1.authCode,
        redirect_uri: baseAuthReq.redirect_uri,
        resource: TEST_RESOURCE,
        client_id: regBody.client_id,
        code_verifier: verifier,
      }),
    });
    expect(replayCodeRes.status).toBe(400);

    // 4. Full zero-DB MCP handshake, discovery, static resources, and static tools (WEB-8)
    const mcpCall = (body: Record<string, unknown>, bearer = grant1.access_token) =>
      app.request(`${TEST_ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
      });

    type RpcBody = { result?: Record<string, unknown>; error?: unknown };

    const initRes = await mcpCall({
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const initBody = await initRes.json() as RpcBody;
    expect(initBody.error).toBeUndefined();
    expect(initBody.result?.protocolVersion).toBe("2025-03-26");

    const pingRes = await mcpCall({ method: "ping" });
    expect(pingRes.status).toBe(200);
    expect(pingRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect((await pingRes.json() as RpcBody).error).toBeUndefined();

    const listToolsRes = await mcpCall({ method: "tools/list" });
    expect(listToolsRes.status).toBe(200);
    const listToolsBody = await listToolsRes.json() as { result: { tools: Array<{ name: string }> }; error?: unknown };
    expect(listToolsBody.error).toBeUndefined();
    expect(listToolsBody.result.tools.some((t) => t.name === "get_rules")).toBe(true);
    expect(listToolsBody.result.tools.some((t) => t.name === "read_producer_game_analysis")).toBe(true);

    const listResourcesRes = await mcpCall({ method: "resources/list" });
    expect(listResourcesRes.status).toBe(200);
    expect(listResourcesRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const listResourcesBody = await listResourcesRes.json() as {
      result?: { resources?: Array<{ uri: string }> };
      error?: unknown;
    };
    expect(listResourcesBody.error).toBeUndefined();
    expect(listResourcesBody.result?.resources?.some((r) => r.uri === "ui://influence/app")).toBe(true);
    expect(listResourcesBody.result?.resources?.some((r) => r.uri === "influence-game://deployed/games")).toBe(true);

    for (const staticUri of ["ui://influence/app", "ui://influence/playback"]) {
      const readRes = await mcpCall({ method: "resources/read", params: { uri: staticUri } });
      expect(readRes.status).toBe(200);
      expect(readRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      const readBody = await readRes.json() as {
        result?: { contents?: Array<{ uri: string; text?: string }> };
        error?: unknown;
      };
      expect(readBody.error).toBeUndefined();
      expect(readBody.result?.contents?.[0]?.uri).toBe(staticUri);
    }

    for (const [toolName, args] of [
      ["get_rules", { gameKind: "influence" }],
      ["search_rules", { gameKind: "influence", query: "shield" }],
      ["list_archetypes", {}],
      ["list_agent_voices", {}],
    ] as const) {
      const toolRes = await mcpCall({
        method: "tools/call",
        params: { name: toolName, arguments: args },
      });
      expect(toolRes.status).toBe(200);
      expect(toolRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      const toolBody = await toolRes.json() as {
        result?: { isError?: boolean; content?: unknown[] };
        error?: unknown;
      };
      expect(toolBody.error).toBeUndefined();
      expect(toolBody.result?.isError).not.toBe(true);
      expect(Array.isArray(toolBody.result?.content)).toBe(true);
    }

    // 5. Introspect active token (0 DB)
    const introspect = async (token: string) => {
      const res = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/introspect`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.INFLUENCE_MCP_INTROSPECTION_SECRET}`,
        },
        body: JSON.stringify({ token }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      return (await res.json()) as { active: boolean };
    };
    expect((await introspect(grant1.access_token)).active).toBe(true);

    // 6. Refresh token rotation (0 DB)
    const refreshRes = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: grant1.refresh_token,
        client_id: regBody.client_id,
      }),
    });
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const refreshedBody = await refreshRes.json() as { access_token: string; refresh_token: string };
    expect(refreshedBody.access_token).not.toBe(grant1.access_token);

    // 7. Replaying old refresh token revokes the entire family at 0 DB
    const reuseRes = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: grant1.refresh_token,
        client_id: regBody.client_id,
      }),
    });
    expect(reuseRes.status).toBe(400);
    expect((await mcpCall({ method: "ping" }, refreshedBody.access_token)).status).toBe(401);

    // 8. Explicit /api/oauth/mcp/revoke for BOTH access token AND refresh token at 0 DB (WEB-8)
    const grantForAccessRevoke = await issueGrant("agents:read");
    expect((await introspect(grantForAccessRevoke.access_token)).active).toBe(true);
    const revokeAccessRes = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: grantForAccessRevoke.access_token, client_id: regBody.client_id }),
    });
    expect(revokeAccessRes.status).toBe(200);
    expect(revokeAccessRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect((await introspect(grantForAccessRevoke.access_token)).active).toBe(false);
    expect((await mcpCall({ method: "ping" }, grantForAccessRevoke.access_token)).status).toBe(401);

    const grantForRefreshRevoke = await issueGrant("agents:read");
    const revokeRefreshRes = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: grantForRefreshRevoke.refresh_token, client_id: regBody.client_id }),
    });
    expect(revokeRefreshRes.status).toBe(200);
    expect(revokeRefreshRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect((await introspect(grantForRefreshRevoke.access_token)).active).toBe(false);
    expect((await mcpCall({ method: "ping" }, grantForRefreshRevoke.access_token)).status).toBe(401);

    // Forged scanner tokens fail closed at 0 DB
    expect((await mcpCall({ method: "ping" }, "forged-scanner-token")).status).toBe(401);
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

    // 9. DB-backed MCP tool AND deployed/games resource lazily call ensureDatabaseReady() (RUN-8)
    const wakingErr = Object.assign(new Error("write CONNECT_TIMEOUT"), { code: "CONNECT_TIMEOUT" });
    const wakingApp = buildZeroDbApp({
      nowMs: () => nowMs,
      onEnsureReady: async () => {
        throw wakingErr;
      },
    });
    const grantForDbTool = await issueGrant("agents:read games:read");

    const dbToolRes = await wakingApp.app.request(`${TEST_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${grantForDbTool.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "list_agents", arguments: {} },
      }),
    });
    expect(dbToolRes.status).toBe(503);
    expect(dbToolRes.headers.get("retry-after")).toBe("3");
    expect(dbToolRes.headers.get(DATABASE_STATE_HEADER)).toBe("waking");
    expect(wakingApp.getEnsureReadyCalls()).toBeGreaterThanOrEqual(1);

    // resources/read for influence-game://deployed/games must also call ensureDatabaseReady() (RUN-8)
    const wakingResourceRes = await wakingApp.app.request(`${TEST_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${grantForDbTool.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "resources/read",
        params: { uri: "influence-game://deployed/games" },
      }),
    });
    expect(wakingResourceRes.status).toBe(503);
    expect(wakingResourceRes.headers.get("retry-after")).toBe("3");
    expect(wakingResourceRes.headers.get(DATABASE_STATE_HEADER)).toBe("waking");
  });

  test("browser /api/auth/me, /api/auth/refresh (30s grace, out-of-order concurrency SEC-1, 35-day RUN-7), and /api/auth/logout run with 0 DB queries", async () => {
    let nowMs = Date.now();
    const transport = createInMemoryCloudAuthStateTransport({ nowMs: () => nowMs });
    setCloudAuthStateTransportForTests(transport);
    await transport.markSeeded(nowMs);

    const userId = "user-zero-wake-web";
    await transport.putUserSnapshot(makeSnapshot(userId, nowMs, {
      handle: "webuser",
      displayName: "Web User",
      roles: ["player"],
      permissions: ["create_agent"],
    }));

    const jwt = await createSessionToken(userId, { roles: ["player"], permissions: ["create_agent"] });
    const issued = await issueCloudWebSessionRefreshToken(userId, { now: new Date(nowMs) });
    const { app, getEnsureReadyCalls } = buildZeroDbApp({ nowMs: () => nowMs });

    // GET /api/auth/me -> 200, 0 DB
    const meRes = await app.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    expect(meRes.status).toBe(200);
    expect(meRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const meBody = await meRes.json() as {
      id: string;
      handle: string;
      loginMethods: { emailPassword: boolean };
      walletOnlyConnection: boolean;
      walletOnlyLoginAddress: string | null;
    };
    expect(meBody.id).toBe(userId);
    expect(meBody.handle).toBe("webuser");
    expect(meBody.loginMethods.emailPassword).toBe(true);
    expect(meBody.walletOnlyConnection).toBe(false);
    expect(meBody.walletOnlyLoginAddress).toBeNull();

    // Wallet-only Privy snapshot with verified external login wallet surfaces true at 0 DB queries,
    // while a legacy snapshot missing walletOnlyLoginAddress fails closed to false/null.
    const walletOnlyId = "user-zero-wake-wallet-only";
    const externalWallet = "0x2222222222222222222222222222222222222222";
    await transport.putUserSnapshot(makeSnapshot(walletOnlyId, nowMs, {
      walletAddress: "0x1111111111111111111111111111111111111111",
      loginMethods: { privy: true, emailPassword: false, farcaster: false },
      walletOnlyConnection: true,
      walletOnlyLoginAddress: externalWallet,
    }));
    const walletOnlyJwt = await createSessionToken(walletOnlyId, { roles: ["player"], permissions: [] });
    const walletOnlyMeRes = await app.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: { Authorization: `Bearer ${walletOnlyJwt}` },
    });
    expect(walletOnlyMeRes.status).toBe(200);
    expect(walletOnlyMeRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await walletOnlyMeRes.json()).toMatchObject({
      id: walletOnlyId,
      walletOnlyConnection: true,
      walletOnlyLoginAddress: externalWallet,
    });

    const legacySnapshotId = "user-zero-wake-legacy-snapshot";
    await transport.putUserSnapshot(makeSnapshot(legacySnapshotId, nowMs, {
      walletAddress: "0x1111111111111111111111111111111111111111",
      loginMethods: { privy: true, emailPassword: false, farcaster: false },
      walletOnlyConnection: true,
    }));
    const legacyJwt = await createSessionToken(legacySnapshotId, { roles: ["player"], permissions: [] });
    const legacyMeRes = await app.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: { Authorization: `Bearer ${legacyJwt}` },
    });
    expect(legacyMeRes.status).toBe(200);
    expect(await legacyMeRes.json()).toMatchObject({
      id: legacySnapshotId,
      walletOnlyConnection: false,
      walletOnlyLoginAddress: null,
    });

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
    const rotatedCookie = extractRefreshCookie(refresh1)!;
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

    // SEC-1 regression: deterministic in-flight race where Tab A starts EARLIER (reads replacedAtMs === null),
    // pauses before its conditional write while Tab B starts LATER and commits first, then Tab A finishes second!
    const racingBase = await issueCloudWebSessionRefreshToken(userId, { now: new Date(nowMs) });
    let releaseTabA!: () => void;
    let tabAReachedRotate!: () => void;
    const tabABarrier = new Promise<void>((resolve) => { releaseTabA = resolve; });
    const tabAWaiting = new Promise<void>((resolve) => { tabAReachedRotate = resolve; });
    let interceptedFirstRotate = false;
    const raceTransport: CloudAuthStateTransport = {
      ...transport,
      async rotateWebRefreshToken(params) {
        if (!interceptedFirstRotate) {
          interceptedFirstRotate = true;
          tabAReachedRotate();
          await tabABarrier;
        }
        return transport.rotateWebRefreshToken(params);
      },
    };
    setCloudAuthStateTransportForTests(raceTransport);

    // Tab A starts at nowMs, reads unreplaced token, then pauses right before TransactWriteItems
    const tabAPromise = rotateWebSessionRefreshToken(makeUnreachableDb(), racingBase.refreshToken, {
      nowFn: () => nowMs,
    });
    await tabAWaiting;

    // Tab B starts LATER (+250ms) and commits its rotation first (replacedAtMs = nowMs + 250)
    nowMs += 250;
    const tabBResult = await rotateWebSessionRefreshToken(makeUnreachableDb(), racingBase.refreshToken, {
      nowFn: () => nowMs,
    });
    expect(tabBResult.status).toBe("ok");

    // Advance clock +50ms and release Tab A: its conditional write fails, rereads fresh clock,
    // and succeeds inside grace window without revoking Tab B's new session!
    nowMs += 50;
    releaseTabA();
    const tabAResult = await tabAPromise;
    expect(tabAResult.status).toBe("ok");
    setCloudAuthStateTransportForTests(transport);

    expect(tabBResult.status === "ok" && tabBResult.refreshToken).toBeTruthy();
    const afterRaceResult = await rotateWebSessionRefreshToken(
      makeUnreachableDb(),
      tabBResult.status === "ok" ? tabBResult.refreshToken! : "",
      { nowFn: () => nowMs + 1_000 },
    );
    expect(afterRaceResult.status).toBe("ok");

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

    const deadRotated = await app.request(`${TEST_ORIGIN}/api/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: TEST_ORIGIN,
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${rotatedCookie}`,
      },
    });
    expect(deadRotated.status).toBe(401);

    // RUN-7 regression: after 35 days (past old 30-day TTL), active user snapshot STILL serves 0-DB!
    const longLived = await issueCloudWebSessionRefreshToken(userId, { now: new Date(nowMs) });
    nowMs += 35 * 24 * 60 * 60 * 1000;
    const day35Refresh = await app.request(`${TEST_ORIGIN}/api/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: TEST_ORIGIN,
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${longLived.refreshToken}`,
      },
    });
    expect(day35Refresh.status).toBe(200);
    expect(day35Refresh.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const day35Jwt = (await day35Refresh.json() as { token: string }).token;
    const day35Me = await app.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: { Authorization: `Bearer ${day35Jwt}` },
    });
    expect(day35Me.status).toBe(200);
    expect(day35Me.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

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

  test("AWS SigV4 transport retries TransactionConflict, distinguishes persistent conflict from reuse, and throws DynamoAuthUnavailableError on persistent UnprocessedKeys (SEC-3, SEC-5, RUN-5)", async () => {
    const sleepCalls: number[] = [];
    let attempt = 0;

    // 1. SEC-3: transient TransactionConflict succeeds on retry for both MCP & web rotation
    const makeConflictThenSucceedFetch = (failCount: number): typeof fetch =>
      (async () => {
        attempt += 1;
        if (attempt <= failCount) {
          return new Response(JSON.stringify({
            __type: "com.amazonaws.dynamodb.v20120810#TransactionCanceledException",
            Message: "Transaction cancelled, please refer cancellation reasons",
            CancellationReasons: [{ Code: "TransactionConflict" }, { Code: "None" }, { Code: "None" }],
          }), { status: 400, headers: { "Content-Type": "application/x-amz-json-1.0" } });
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "Content-Type": "application/x-amz-json-1.0" },
        });
      }) as unknown as typeof fetch;

    const nowIso = new Date().toISOString();
    const mcpTransport = createAwsSigV4AuthStateTransport(
      { region: "us-west-1", tableName: "HouseAuthState-test" },
      {
        fetchFn: makeConflictThenSucceedFetch(2),
        resolveCredentials: TEST_AWS_CREDENTIALS,
        sleepFn: async (ms) => { sleepCalls.push(ms); },
      },
    );
    const mcpRotated = await mcpTransport.rotateMcpRefreshToken({
      oldTokenHash: "sha256:old-mcp",
      tokenFamilyId: "fam-mcp",
      nowIso,
      newRefreshToken: {
        id: "rt-2",
        tokenHash: "sha256:new-mcp-rt",
        tokenFamilyId: "fam-mcp",
        userId: "u1",
        walletAddress: null,
        clientId: "c1",
        resourceUri: TEST_RESOURCE,
        scope: "agents:read",
        audience: MCP_OAUTH_AUDIENCE,
        purpose: MCP_OAUTH_PURPOSE,
        expiresAt: nowIso,
        replacedAt: null,
        revokedAt: null,
        reusedAt: null,
        createdAtMs: Date.now(),
      },
      newRefreshTtlEpochSeconds: Math.floor(Date.now() / 1000) + 3600,
      newAccessToken: {
        id: "at-2",
        tokenHash: "sha256:new-mcp-at",
        userId: "u1",
        walletAddress: null,
        clientId: "c1",
        resourceUri: TEST_RESOURCE,
        scope: "agents:read",
        audience: MCP_OAUTH_AUDIENCE,
        purpose: MCP_OAUTH_PURPOSE,
        refreshTokenId: "rt-2",
        refreshTokenFamilyId: "fam-mcp",
        expiresAt: nowIso,
        revokedAt: null,
        createdAtMs: Date.now(),
      },
      newAccessTtlEpochSeconds: Math.floor(Date.now() / 1000) + 3600,
      familyTtlEpochSeconds: Math.floor(Date.now() / 1000) + 3600,
    });
    expect(mcpRotated).toEqual({ ok: true });
    expect(attempt).toBe(3);
    expect(sleepCalls.length).toBe(2);

    attempt = 0;
    const webTransport = createAwsSigV4AuthStateTransport(
      { region: "us-west-1", tableName: "HouseAuthState-test" },
      {
        fetchFn: makeConflictThenSucceedFetch(1),
        resolveCredentials: TEST_AWS_CREDENTIALS,
        sleepFn: async () => undefined,
      },
    );
    const webRotated = await webTransport.rotateWebRefreshToken({
      oldTokenHash: "sha256:old-web",
      tokenFamilyId: "fam-web",
      replacedAtMs: Date.now(),
      newToken: {
        id: "wrt-2",
        tokenHash: "sha256:new-web",
        tokenFamilyId: "fam-web",
        userId: "u1",
        authenticatedAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
        replacedAtMs: null,
        revokedAtMs: null,
        reusedAtMs: null,
        createdAtMs: Date.now(),
      },
      newTtlEpochSeconds: Math.floor(Date.now() / 1000) + 3600,
      familyTtlEpochSeconds: Math.floor(Date.now() / 1000) + 3600,
    });
    expect(webRotated).toEqual({ ok: true });
    expect(attempt).toBe(2);

    // 2. SEC-3: exhausted TransactionConflict where reread shows token still unreplaced throws DynamoAuthUnavailableError
    const activeTokenDoc = {
      id: "wrt-1",
      tokenHash: "sha256:old-web",
      tokenFamilyId: "fam-web",
      userId: "u1",
      authenticatedAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
      replacedAtMs: null,
      revokedAtMs: null,
      reusedAtMs: null,
      createdAtMs: Date.now(),
    };
    const activeFamilyDoc = { familyId: "fam-web", userId: "u1", revokedAt: null, createdAtMs: Date.now() };
    const persistentConflictTransport = createAwsSigV4AuthStateTransport(
      { region: "us-west-1", tableName: "HouseAuthState-test" },
      {
        resolveCredentials: TEST_AWS_CREDENTIALS,
        sleepFn: async () => undefined,
        fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
          const target = (init?.headers as Record<string, string>)["x-amz-target"] ?? "";
          if (target.endsWith(".TransactWriteItems")) {
            return new Response(JSON.stringify({
              __type: "com.amazonaws.dynamodb.v20120810#TransactionCanceledException",
              CancellationReasons: [{ Code: "TransactionConflict" }, { Code: "None" }, { Code: "None" }],
            }), { status: 400 });
          }
          if (target.endsWith(".GetItem")) {
            return new Response(JSON.stringify({
              Item: { pk: { S: "web:rt:sha256:old-web" }, payload: { S: JSON.stringify(activeTokenDoc) } },
            }), { status: 200 });
          }
          return new Response(JSON.stringify({
            Responses: {
              "HouseAuthState-test": [
                { pk: { S: "web:fam:fam-web" }, payload: { S: JSON.stringify(activeFamilyDoc) } },
              ],
            },
          }), { status: 200 });
        }) as unknown as typeof fetch,
      },
    );
    await expect(persistentConflictTransport.rotateWebRefreshToken({
      oldTokenHash: "sha256:old-web",
      tokenFamilyId: "fam-web",
      replacedAtMs: Date.now(),
      newToken: { ...activeTokenDoc, id: "wrt-3", tokenHash: "sha256:new-web-3" },
      newTtlEpochSeconds: Math.floor(Date.now() / 1000) + 3600,
      familyTtlEpochSeconds: Math.floor(Date.now() / 1000) + 3600,
    })).rejects.toBeInstanceOf(DynamoAuthUnavailableError);

    // 3. SEC-5 / RUN-5: persistent UnprocessedKeys throws DynamoAuthUnavailableError -> 503 without clearing cookie or waking DB!
    let batchAttempts = 0;
    const partialBatchTransport = createAwsSigV4AuthStateTransport(
      { region: "us-west-1", tableName: "HouseAuthState-test" },
      {
        resolveCredentials: TEST_AWS_CREDENTIALS,
        sleepFn: async () => undefined,
        fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
          const target = (init?.headers as Record<string, string>)["x-amz-target"] ?? "";
          if (target.endsWith(".GetItem")) {
            return new Response(JSON.stringify({
              Item: { pk: { S: "web:rt:sha256:old-web" }, payload: { S: JSON.stringify(activeTokenDoc) } },
            }), { status: 200 });
          }
          if (target.endsWith(".BatchGetItem")) {
            batchAttempts += 1;
            return new Response(JSON.stringify({
              Responses: { "HouseAuthState-test": [] },
              UnprocessedKeys: {
                "HouseAuthState-test": {
                  Keys: [{ pk: { S: "web:fam:fam-web" } }, { pk: { S: "user:u1" } }],
                  ConsistentRead: true,
                },
              },
            }), { status: 200 });
          }
          return new Response(JSON.stringify({}), { status: 200 });
        }) as unknown as typeof fetch,
      },
    );
    await expect(partialBatchTransport.getWebRefreshTokenBundle("sha256:old-web"))
      .rejects.toBeInstanceOf(DynamoAuthUnavailableError);
    expect(batchAttempts).toBe(4);

    // HTTP /api/auth/refresh with persistent UnprocessedKeys returns 503, preserves cookie, 0 DB wakes
    setCloudAuthStateTransportForTests(partialBatchTransport);
    const { app, getEnsureReadyCalls } = buildZeroDbApp();
    const unavailableRes = await app.request(`${TEST_ORIGIN}/api/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: TEST_ORIGIN,
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=valid-refresh-cookie-value`,
      },
    });
    expect(unavailableRes.status).toBe(503);
    expect(unavailableRes.headers.get("retry-after")).toBe("2");
    expect(hasClearedRefreshCookie(unavailableRes)).toBe(false);
    expect(await unavailableRes.json()).toMatchObject({
      code: "AUTH_STATE_UNAVAILABLE",
      retryable: true,
    });
    expect(getEnsureReadyCalls()).toBe(0);
  });
});

describe("cloud auth state Postgres sync, cutover, revocation, owner-learning, and backfill", () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of [
      "JWT_SECRET",
      "PUBLIC_URL",
      "WEB_BASE_URL",
      "MCP_OAUTH_RESOURCE_URI",
      "HOUSE_ASYNC_JOBS_QUEUE_URL",
      "HOUSE_AUTH_STATE_TABLE",
      "GIT_SHA",
      "INFLUENCE_DEPLOYMENT_SHA",
    ]) {
      savedEnv[key] = process.env[key];
    }
    delete process.env.HOUSE_AUTH_STATE_TABLE;
    process.env.JWT_SECRET = "test-cloud-auth-pg-secret-minimum-32-chars!";
    process.env.PUBLIC_URL = TEST_ORIGIN;
    process.env.WEB_BASE_URL = TEST_ORIGIN;
    process.env.MCP_OAUTH_RESOURCE_URI = TEST_RESOURCE;
    process.env.GIT_SHA = TEST_DEPLOY_SHA;
    process.env.INFLUENCE_DEPLOYMENT_SHA = TEST_DEPLOY_SHA;
  });

  afterEach(() => {
    setCloudAuthStateTransportForTests(null);
    setCloudJobTransportForTests(null);
    setCloudWakeupOutboxStoreForTests(null);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("backfills active Postgres MCP clients, auth codes (RUN-4), tokens, & web sessions; enforces ban -> unban -> post-unban 200 -> delete 401 (WEB-7)", async () => {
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

    // Issue legacy Postgres-only client, MCP tokens, an UNUSED pre-cutover auth code (RUN-4), and web refresh token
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

    const approve1 = await authorizeMcpOAuth(db, { id: userId, walletAddress: null, displayName: "Player One" }, {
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
    const code1 = new URL(approve1.body.redirectTo as string).searchParams.get("code")!;
    const tokRes = await exchangeMcpOAuthCode(db, {
      grant_type: "authorization_code",
      code: code1,
      redirect_uri: "http://127.0.0.1:41111/cb",
      resource: TEST_RESOURCE,
      client_id: clientId,
      code_verifier: verifier,
    });
    expect(tokRes.status).toBe(200);
    const legacyMcpAccess = tokRes.body.access_token as string;
    const legacyMcpRefresh = tokRes.body.refresh_token as string;

    // Pre-cutover in-flight authorization code NOT yet exchanged before migration (RUN-4)
    const preCutoverApprove = await authorizeMcpOAuth(db, { id: userId, walletAddress: null, displayName: "Player One" }, {
      response_type: "code",
      client_id: clientId,
      redirect_uri: "http://127.0.0.1:41111/cb",
      resource: TEST_RESOURCE,
      scope: "agents:read",
      selected_scope: "agents:read",
      decision: "approve",
      state: "st-pre-cutover",
      code_challenge: pkceChallenge(verifier),
      code_challenge_method: "S256",
    });
    const preCutoverCode = new URL(preCutoverApprove.body.redirectTo as string).searchParams.get("code")!;
    const legacyWebRefresh = await issueWebSessionRefreshToken(db, userId);

    // Enable DynamoDB and run backfill
    const transport = createInMemoryCloudAuthStateTransport();
    setCloudAuthStateTransportForTests(transport);
    const summary = await backfillCloudAuthStateFromDb(db);
    expect(summary.skipped).toBe(false);
    expect(summary.mcpClients).toBeGreaterThanOrEqual(1);
    expect(summary.mcpAuthCodes).toBeGreaterThanOrEqual(1);
    expect(summary.mcpRefreshTokens).toBeGreaterThanOrEqual(1);
    expect(summary.mcpAccessTokens).toBeGreaterThanOrEqual(1);
    expect(summary.webRefreshTokens).toBeGreaterThanOrEqual(1);
    expect(await transport.isSeeded()).toBe(true);

    // Build zero-DB app (fails if Postgres is touched!)
    const zeroApp = new Hono();
    const deadDb = makeUnreachableDb();
    zeroApp.route("/", createAuthRoutes(deadDb));
    zeroApp.route("/", createMcpOAuthRoutes(deadDb, () => undefined));
    zeroApp.route("/", createMcpRoutes(deadDb, { auditLogger: () => undefined }));

    // RUN-4: exchange the pre-cutover auth code AFTER seeding at 0 DB!
    const preCutoverExchange = await zeroApp.request(`${TEST_ORIGIN}/api/oauth/mcp/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: preCutoverCode,
        redirect_uri: "http://127.0.0.1:41111/cb",
        resource: TEST_RESOURCE,
        client_id: clientId,
        code_verifier: verifier,
      }),
    });
    expect(preCutoverExchange.status).toBe(200);
    expect(((await preCutoverExchange.json()) as { access_token: string }).access_token).toBeTruthy();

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

    // Ban with cutoff cleanly AFTER preBanJwt iat (wait past current second boundary for crisp iat separation)
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    const banCutoffMs = Date.now();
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

    // Unban user: pre-ban tokens stay permanently dead via revokedBeforeMs, while a NEW session succeeds! (WEB-7)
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

    // Issue fresh post-unban session AFTER banCutoffMs and prove it returns 200 BEFORE deletion (WEB-7)
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    const postUnbanJwt = await createSessionToken(userId);
    const beforeDeleteRes = await zeroApp.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: { Authorization: `Bearer ${postUnbanJwt}` },
    });
    expect(beforeDeleteRes.status).toBe(200);

    // Owner-learning pending marker version stays null when absent
    expect(await transport.getOwnerLearningPendingOfferVersion(userId)).toBeNull();
    await recordOwnerLearningPendingOfferInCloud(userId);
    expect(await transport.getOwnerLearningPendingOfferVersion(userId)).toBeTruthy();

    // Now deleteAccount revokes that previously-valid 200 session immediately! (WEB-7)
    await deleteAccount(db, userId);
    const snapAfterDelete = await transport.getUserSnapshot(userId);
    expect(snapAfterDelete?.deletedAt).toBeTruthy();
    expect((await zeroApp.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: { Authorization: `Bearer ${postUnbanJwt}` },
    })).status).toBe(401);
  });

  test("interrupted backfill monotonicity (RUN-2) and multi-rotation web family import (RUN-3)", async () => {
    const db = await setupTestDB();
    await seedRBAC(db);
    const userId = randomUUID();
    await db.insert(schema.users).values({ id: userId, displayName: "Backfill User", handle: "bfuser" });
    await recordCurrentLegalAcceptance(db, userId, "account_creation", TEST_DEPLOY_SHA);

    setCloudAuthStateTransportForTests(null);
    const reg = await registerMcpOAuthClient(db, {
      client_name: "Cutover Client",
      redirect_uris: ["http://127.0.0.1:42222/cb"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "agents:read games:read",
    });
    const clientId = reg.body.client_id as string;
    const verifier = "cutover-verifier-value-at-least-43-characters-long-1234";
    const approved = await authorizeMcpOAuth(db, { id: userId, walletAddress: null, displayName: "Backfill User" }, {
      response_type: "code",
      client_id: clientId,
      redirect_uri: "http://127.0.0.1:42222/cb",
      resource: TEST_RESOURCE,
      scope: "agents:read games:read",
      selected_scope: "agents:read games:read",
      decision: "approve",
      state: "st-cutover",
      code_challenge: pkceChallenge(verifier),
      code_challenge_method: "S256",
    });
    const code = new URL(approved.body.redirectTo as string).searchParams.get("code")!;
    const tokRes = await exchangeMcpOAuthCode(db, {
      grant_type: "authorization_code",
      code,
      redirect_uri: "http://127.0.0.1:42222/cb",
      resource: TEST_RESOURCE,
      client_id: clientId,
      code_verifier: verifier,
    });
    const oldMcpRefresh = tokRes.body.refresh_token as string;

    // Insert 12 unexpired web refresh tokens sharing ONE tokenFamilyId (RUN-3)
    const sharedFamilyId = randomUUID();
    const now = new Date();
    const futureExp = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    const rawTokens: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const raw = `multi-rotation-token-${i}-${randomUUID()}`;
      rawTokens.push(raw);
      await db.insert(schema.userSessionRefreshTokens).values({
        id: randomUUID(),
        tokenHash: `sha256:${createHash("sha256").update(raw).digest("hex")}`,
        tokenFamilyId: sharedFamilyId,
        userId,
        authenticatedAt: now,
        expiresAt: futureExp,
        replacedAt: i < 11 ? now : null,
        createdAt: now,
      });
    }

    // First backfill fails right before markSeeded (simulating interrupted migration)
    const base = createInMemoryCloudAuthStateTransport();
    let failMarkSeeded = true;
    let webFamilyWrites = 0;
    const wrapped: CloudAuthStateTransport = {
      ...base,
      async putFamilyMonotonic(kind, family, ttl) {
        if (kind === "web" && family.familyId === sharedFamilyId) webFamilyWrites += 1;
        return base.putFamilyMonotonic(kind, family, ttl);
      },
      async markSeeded(ts) {
        if (failMarkSeeded) throw new Error("Simulated interruption before markSeeded");
        return base.markSeeded(ts);
      },
    };
    setCloudAuthStateTransportForTests(wrapped);

    await expect(backfillCloudAuthStateFromDb(db)).rejects.toThrow("Simulated interruption");
    expect(await base.isSeeded()).toBe(false);
    // RUN-3: shared web family written ONCE despite 12 unexpired rows in that family!
    expect(webFamilyWrites).toBe(1);

    // Now live traffic rotates the MCP refresh token and revokes the web family in DynamoDB!
    const liveRotate = await exchangeMcpOAuthCode(db, {
      grant_type: "refresh_token",
      refresh_token: oldMcpRefresh,
      client_id: clientId,
    });
    expect(liveRotate.status).toBe(200);
    const liveNewMcpRefresh = liveRotate.body.refresh_token as string;
    await base.revokeWebFamily(sharedFamilyId, userId, new Date().toISOString(), Math.floor(futureExp.getTime() / 1000) + 3600);

    // Retry backfill AND run explicit --reconcile: must NEVER overwrite live DynamoDB rotation/revocation! (RUN-2)
    failMarkSeeded = false;
    await backfillCloudAuthStateFromDb(db);
    expect(await base.isSeeded()).toBe(true);
    await backfillCloudAuthStateFromDb(db, { reconcile: true });

    // Replaying the OLD MCP refresh token must STILL see replacedAt (rejected as reuse, not re-activated!)
    const replayOld = await exchangeMcpOAuthCode(makeUnreachableDb(), {
      grant_type: "refresh_token",
      refresh_token: oldMcpRefresh,
      client_id: clientId,
    });
    expect(replayOld.status).toBe(400);
    expect(liveNewMcpRefresh).toBeTruthy();

    // The revoked web family must STILL be revoked (not un-revoked by Postgres rows!)
    const latestWebHash = `sha256:${createHash("sha256").update(rawTokens[11]!).digest("hex")}`;
    const webBundle = await base.getWebRefreshTokenBundle(latestWebHash);
    expect(webBundle.family?.revokedAt).toBeTruthy();
  });

  test("login fails closed (503, no cookie) on DynamoDB write failure (SEC-2), and profile/legal sync failure returns 503 + enqueues durable reconciliation (SEC-4)", async () => {
    const db = await setupTestDB();
    await seedRBAC(db);
    const userId = randomUUID();
    await db.insert(schema.users).values({
      id: userId,
      displayName: "Original Name",
      handle: "originalname",
    });

    const base = createInMemoryCloudAuthStateTransport();
    let failWebRefreshWrite = false;
    let failUserSnapshotPut = false;
    const flakyTransport: CloudAuthStateTransport = {
      ...base,
      async putWebRefreshToken(token, ttl, family) {
        if (failWebRefreshWrite) throw new DynamoAuthUnavailableError("Simulated DynamoDB write failure");
        return base.putWebRefreshToken(token, ttl, family);
      },
      async putUserSnapshot(snapshot, options) {
        if (failUserSnapshotPut) throw new DynamoAuthUnavailableError("Simulated DynamoDB snapshot write failure");
        return base.putUserSnapshot(snapshot, options);
      },
    };
    setCloudAuthStateTransportForTests(flakyTransport);
    await base.markSeeded(Date.now());
    await syncUserAuthSnapshotToCloud(db, userId);

    const enqueuedMessages: Array<{ queueUrl: string; body: string }> = [];
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = TEST_QUEUE_URL;
    setCloudJobTransportForTests({
      async send(input) {
        enqueuedMessages.push({ queueUrl: input.queueUrl, body: input.body });
        return { messageId: `msg-${enqueuedMessages.length}` };
      },
    });

    // 1. SEC-2: login returns 503 without setting refresh cookie when DynamoDB refresh mirror fails
    const loginApp = new Hono();
    loginApp.route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      clerkVerifier: {
        provider: "clerk",
        verify: async () => ({
          status: "verified",
          evidence: {
            provider: "clerk",
            subject: `clerk-${userId}`,
            owner: {
              kind: "email",
              normalizedEmail: "sec2@example.com",
            },
            productWalletAddress: null,
          },
        }),
      },
    }));
    await db.insert(schema.authenticationCredentials).values({
      id: randomUUID(),
      userId,
      provider: "clerk",
      providerSubject: `clerk-${userId}`,
    });
    await db.insert(schema.verifiedEmailClaims).values({
      emailHash: hashAccountEmail("sec2@example.com"),
      userId,
      state: "active",
    });
    await recordCurrentLegalAcceptance(db, userId, "account_creation", TEST_DEPLOY_SHA);
    await syncUserAuthSnapshotToCloud(db, userId);

    failWebRefreshWrite = true;
    const failedLoginRes = await loginApp.request(`${TEST_ORIGIN}/api/auth/managed/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify({ token: "valid-clerk-token" }),
    });
    expect(failedLoginRes.status).toBe(503);
    expect(extractRefreshCookie(failedLoginRes)).toBeNull();
    expect(await failedLoginRes.json()).toMatchObject({
      code: "AUTH_STATE_UNAVAILABLE",
      retryable: true,
    });
    failWebRefreshWrite = false;

    // Retrying login after DynamoDB recovers sets a refresh cookie whose first refresh succeeds at 0 DB!
    const okLoginRes = await loginApp.request(`${TEST_ORIGIN}/api/auth/managed/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify({ token: "valid-clerk-token" }),
    });
    expect(okLoginRes.status).toBe(200);
    const recoveredCookie = extractRefreshCookie(okLoginRes);
    expect(recoveredCookie).toBeTruthy();
    const firstRefreshRes = await loginApp.request(`${TEST_ORIGIN}/api/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: TEST_ORIGIN,
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${recoveredCookie}`,
      },
    });
    expect(firstRefreshRes.status).toBe(200);

    // 1b. Real Postgres snapshot projection for walletOnlyConnection + walletOnlyLoginAddress:
    //     syncUserAuthSnapshotToCloud projects the verified external login wallet (not the embedded wallet),
    //     and linking email/password refreshes the DynamoDB snapshot to false/null BEFORE refresh-token mirroring
    //     so even a refresh-mirror failure cannot leave wallet display enabled for existing zero-wake sessions.
    const walletUserId = randomUUID();
    const embeddedWallet = "0x1111111111111111111111111111111111111111";
    const externalWallet = "0x2222222222222222222222222222222222222222";
    await db.insert(schema.users).values({
      id: walletUserId,
      walletAddress: embeddedWallet,
      displayName: null,
    });
    await db.insert(schema.authenticationCredentials).values({
      id: randomUUID(),
      userId: walletUserId,
      provider: "privy",
      providerSubject: `privy-${walletUserId}`,
      loginWalletAddress: externalWallet,
    });
    await recordCurrentLegalAcceptance(db, walletUserId, "account_creation", TEST_DEPLOY_SHA);
    await syncUserAuthSnapshotToCloud(db, walletUserId);

    const existingJwt = await createSessionToken(walletUserId, { roles: [], permissions: [] });
    const existingRefresh = await issueCloudWebSessionRefreshToken(walletUserId, { now: new Date() });
    const { app: zeroWakeApp } = buildZeroDbApp();

    const beforeMe = await zeroWakeApp.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: { Authorization: `Bearer ${existingJwt}` },
    });
    expect(beforeMe.status).toBe(200);
    expect(beforeMe.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await beforeMe.json()).toMatchObject({
      id: walletUserId,
      walletOnlyConnection: true,
      walletOnlyLoginAddress: externalWallet,
    });

    const beforeRefresh = await zeroWakeApp.request(`${TEST_ORIGIN}/api/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: TEST_ORIGIN,
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${existingRefresh.refreshToken}`,
      },
    });
    expect(beforeRefresh.status).toBe(200);
    expect(beforeRefresh.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await beforeRefresh.json()).toMatchObject({
      user: {
        id: walletUserId,
        walletOnlyConnection: true,
        walletOnlyLoginAddress: externalWallet,
      },
    });
    const postFirstRefreshCookie = extractRefreshCookie(beforeRefresh)!;
    expect(postFirstRefreshCookie).toBeTruthy();

    const linkApp = new Hono();
    linkApp.route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      clerkVerifier: {
        provider: "clerk",
        verify: async () => ({
          status: "verified",
          evidence: {
            provider: "clerk",
            subject: `clerk-${walletUserId}`,
            owner: {
              kind: "email",
              normalizedEmail: "wallet-link-mirror-fail@example.test",
            },
            productWalletAddress: null,
          },
        }),
      },
      verifyPrivyToken: async () => `privy-${walletUserId}`,
      getPrivyUser: async () => ({
        id: `privy-${walletUserId}`,
        createdAt: new Date(),
        isGuest: false,
        customMetadata: {},
        linkedAccounts: [
          {
            type: "wallet",
            address: embeddedWallet,
            chainType: "ethereum",
            walletClientType: "privy",
            verifiedAt: new Date(),
            firstVerifiedAt: new Date(),
            latestVerifiedAt: new Date(),
          },
          {
            type: "wallet",
            address: externalWallet,
            chainType: "ethereum",
            walletClientType: "metamask",
            verifiedAt: new Date(),
            firstVerifiedAt: new Date(),
            latestVerifiedAt: new Date(),
          },
        ],
      }),
    }));

    failWebRefreshWrite = true;
    const failedLinkRes = await linkApp.request(`${TEST_ORIGIN}/api/auth/managed/link`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_ORIGIN,
        Authorization: `Bearer ${existingJwt}`,
      },
      body: JSON.stringify({
        token: "valid-clerk-link",
        privyToken: "valid-privy-proof",
        confirm: true,
      }),
    });
    expect(failedLinkRes.status).toBe(503);
    expect(extractRefreshCookie(failedLinkRes)).toBeNull();
    failWebRefreshWrite = false;

    // Even though refresh-token mirroring failed, the user snapshot was synchronized first so existing
    // zero-wake sessions immediately see walletOnlyConnection: false and walletOnlyLoginAddress: null.
    const afterMe = await zeroWakeApp.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: { Authorization: `Bearer ${existingJwt}` },
    });
    expect(afterMe.status).toBe(200);
    expect(afterMe.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await afterMe.json()).toMatchObject({
      id: walletUserId,
      loginMethods: { privy: true, emailPassword: true, farcaster: false },
      walletOnlyConnection: false,
      walletOnlyLoginAddress: null,
    });

    const afterRefresh = await zeroWakeApp.request(`${TEST_ORIGIN}/api/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: TEST_ORIGIN,
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${postFirstRefreshCookie}`,
      },
    });
    expect(afterRefresh.status).toBe(200);
    expect(afterRefresh.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await afterRefresh.json()).toMatchObject({
      user: {
        id: walletUserId,
        loginMethods: { privy: true, emailPassword: true, farcaster: false },
        walletOnlyConnection: false,
        walletOnlyLoginAddress: null,
      },
    });

    // 1c. F-006: Even if SQL refresh-token insertion fails inside issueBrowserSessionResponse AFTER
    //     linkManagedAuthenticationCredential commits, the DynamoDB snapshot is still synchronized
    //     so existing zero-wake /me and /refresh sessions immediately return false/null.
    const sqlFailUserId = randomUUID();
    const sqlFailEmbedded = "0x3333333333333333333333333333333333333333";
    const sqlFailExternal = "0x4444444444444444444444444444444444444444";
    await db.insert(schema.users).values({
      id: sqlFailUserId,
      walletAddress: sqlFailEmbedded,
      displayName: null,
    });
    await db.insert(schema.authenticationCredentials).values({
      id: randomUUID(),
      userId: sqlFailUserId,
      provider: "privy",
      providerSubject: `privy-${sqlFailUserId}`,
      loginWalletAddress: sqlFailExternal,
    });
    await recordCurrentLegalAcceptance(db, sqlFailUserId, "account_creation", TEST_DEPLOY_SHA);
    await syncUserAuthSnapshotToCloud(db, sqlFailUserId);

    const sqlFailJwt = await createSessionToken(sqlFailUserId, { roles: [], permissions: [] });
    const sqlFailRefresh = await issueCloudWebSessionRefreshToken(sqlFailUserId, { now: new Date() });
    const sqlFailBeforeMe = await zeroWakeApp.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: { Authorization: `Bearer ${sqlFailJwt}` },
    });
    expect(sqlFailBeforeMe.status).toBe(200);
    expect(await sqlFailBeforeMe.json()).toMatchObject({
      id: sqlFailUserId,
      walletOnlyConnection: true,
      walletOnlyLoginAddress: sqlFailExternal,
    });

    const sqlFailLinkApp = new Hono();
    sqlFailLinkApp.route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      clerkVerifier: {
        provider: "clerk",
        verify: async () => ({
          status: "verified",
          evidence: {
            provider: "clerk",
            subject: `clerk-${sqlFailUserId}`,
            owner: {
              kind: "email",
              normalizedEmail: "wallet-link-sql-fail@example.test",
            },
            productWalletAddress: null,
          },
        }),
      },
      verifyPrivyToken: async () => `privy-${sqlFailUserId}`,
      getPrivyUser: async () => ({
        id: `privy-${sqlFailUserId}`,
        createdAt: new Date(),
        isGuest: false,
        customMetadata: {},
        linkedAccounts: [
          {
            type: "wallet",
            address: sqlFailEmbedded,
            chainType: "ethereum",
            walletClientType: "privy",
            verifiedAt: new Date(),
            firstVerifiedAt: new Date(),
            latestVerifiedAt: new Date(),
          },
          {
            type: "wallet",
            address: sqlFailExternal,
            chainType: "ethereum",
            walletClientType: "metamask",
            verifiedAt: new Date(),
            firstVerifiedAt: new Date(),
            latestVerifiedAt: new Date(),
          },
        ],
      }),
    }));

    await db.execute(sql`
      CREATE OR REPLACE FUNCTION test_fail_web_refresh_insert()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'Simulated SQL refresh token insert failure';
      END;
      $$;
    `);
    await db.execute(sql`DROP TRIGGER IF EXISTS test_fail_web_refresh_insert_trigger ON user_session_refresh_tokens`);
    await db.execute(sql`
      CREATE TRIGGER test_fail_web_refresh_insert_trigger
      BEFORE INSERT ON user_session_refresh_tokens
      FOR EACH ROW EXECUTE FUNCTION test_fail_web_refresh_insert();
    `);
    try {
      const sqlFailedLinkRes = await sqlFailLinkApp.request(`${TEST_ORIGIN}/api/auth/managed/link`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: TEST_ORIGIN,
          Authorization: `Bearer ${sqlFailJwt}`,
        },
        body: JSON.stringify({
          token: "valid-clerk-sql-fail",
          privyToken: "valid-privy-sql-fail",
          confirm: true,
        }),
      });
      expect(sqlFailedLinkRes.status).toBe(500);
      expect(extractRefreshCookie(sqlFailedLinkRes)).toBeNull();
    } finally {
      await db.execute(sql`DROP TRIGGER IF EXISTS test_fail_web_refresh_insert_trigger ON user_session_refresh_tokens`);
      await db.execute(sql`DROP FUNCTION IF EXISTS test_fail_web_refresh_insert()`);
    }

    const sqlFailAfterMe = await zeroWakeApp.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: { Authorization: `Bearer ${sqlFailJwt}` },
    });
    expect(sqlFailAfterMe.status).toBe(200);
    expect(sqlFailAfterMe.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await sqlFailAfterMe.json()).toMatchObject({
      id: sqlFailUserId,
      loginMethods: { privy: true, emailPassword: true, farcaster: false },
      walletOnlyConnection: false,
      walletOnlyLoginAddress: null,
    });

    const sqlFailAfterRefresh = await zeroWakeApp.request(`${TEST_ORIGIN}/api/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: TEST_ORIGIN,
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${sqlFailRefresh.refreshToken}`,
      },
    });
    expect(sqlFailAfterRefresh.status).toBe(200);
    expect(sqlFailAfterRefresh.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await sqlFailAfterRefresh.json()).toMatchObject({
      user: {
        id: sqlFailUserId,
        loginMethods: { privy: true, emailPassword: true, farcaster: false },
        walletOnlyConnection: false,
        walletOnlyLoginAddress: null,
      },
    });

    // 1d. F-008: Rejected duplicate Privy create_account (409) with a rotated external wallet leaves
    //     both SQL and cloud wallet state unchanged; subsequent sign_in updates both SQL and cloud.
    const dupUserId = randomUUID();
    const dupEmbedded = "0x6666666666666666666666666666666666666666";
    const dupExternalOld = "0x7777777777777777777777777777777777777777";
    const dupExternalNew = "0x8888888888888888888888888888888888888888";
    await db.insert(schema.users).values({
      id: dupUserId,
      walletAddress: dupEmbedded,
      displayName: null,
    });
    await db.insert(schema.authenticationCredentials).values({
      id: randomUUID(),
      userId: dupUserId,
      provider: "privy",
      providerSubject: `privy-${dupUserId}`,
      loginWalletAddress: dupExternalOld,
    });
    await recordCurrentLegalAcceptance(db, dupUserId, "account_creation", TEST_DEPLOY_SHA);
    await syncUserAuthSnapshotToCloud(db, dupUserId);

    const dupJwt = await createSessionToken(dupUserId, { roles: [], permissions: [] });
    const dupApp = new Hono();
    dupApp.route("/", createAuthRoutes(db, {
      verifyPrivyToken: async () => `privy-${dupUserId}`,
      isInviteRequired: async () => false,
      verifySignupHuman: async (token) => createHash("sha256").update(token).digest("hex"),
      checkModerationAvailable: async () => true,
      getPrivyUser: async () => ({
        id: `privy-${dupUserId}`,
        createdAt: new Date(),
        isGuest: false,
        customMetadata: {},
        linkedAccounts: [
          {
            type: "wallet",
            address: dupEmbedded,
            chainType: "ethereum",
            walletClientType: "privy",
            verifiedAt: new Date(),
            firstVerifiedAt: new Date(),
            latestVerifiedAt: new Date(),
          },
          {
            type: "wallet",
            address: dupExternalNew,
            chainType: "ethereum",
            walletClientType: "metamask",
            verifiedAt: new Date(),
            firstVerifiedAt: new Date(),
            latestVerifiedAt: new Date(),
          },
        ],
      }),
    }));

    const dupRejected = await dupApp.request(`${TEST_ORIGIN}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify({
        token: "privy-dup-create",
        intent: "create_account",
        turnstileToken: randomUUID(),
        acceptTerms: true,
        termsVersion: CURRENT_TERMS_VERSION,
        privacyVersion: CURRENT_PRIVACY_VERSION,
        deploymentSha: TEST_DEPLOY_SHA,
      }),
    });
    expect(dupRejected.status).toBe(409);

    const [dupCredAfterReject] = await db
      .select({ loginWalletAddress: schema.authenticationCredentials.loginWalletAddress })
      .from(schema.authenticationCredentials)
      .where(eq(schema.authenticationCredentials.userId, dupUserId));
    expect(dupCredAfterReject?.loginWalletAddress).toBe(dupExternalOld);
    const dupMeAfterReject = await zeroWakeApp.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: { Authorization: `Bearer ${dupJwt}` },
    });
    expect(dupMeAfterReject.status).toBe(200);
    expect(await dupMeAfterReject.json()).toMatchObject({
      id: dupUserId,
      walletOnlyConnection: true,
      walletOnlyLoginAddress: dupExternalOld,
    });

    const dupSignIn = await dupApp.request(`${TEST_ORIGIN}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify({
        token: "privy-dup-signin",
        intent: "sign_in",
      }),
    });
    expect(dupSignIn.status).toBe(200);
    const [dupCredAfterSignIn] = await db
      .select({ loginWalletAddress: schema.authenticationCredentials.loginWalletAddress })
      .from(schema.authenticationCredentials)
      .where(eq(schema.authenticationCredentials.userId, dupUserId));
    expect(dupCredAfterSignIn?.loginWalletAddress).toBe(dupExternalNew);
    const dupMeAfterSignIn = await zeroWakeApp.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: { Authorization: `Bearer ${dupJwt}` },
    });
    expect(dupMeAfterSignIn.status).toBe(200);
    expect(dupMeAfterSignIn.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await dupMeAfterSignIn.json()).toMatchObject({
      id: dupUserId,
      walletOnlyConnection: true,
      walletOnlyLoginAddress: dupExternalNew,
    });

    // 2. SEC-4a: PATCH /api/profile returns 503 (never 200!) and enqueues auth_state_snapshot_sync when DynamoDB write fails
    const profileApp = new Hono();
    profileApp.route("/", createProfileRoutes(db, {
      moderatePublicIdentity: async () => ({ status: "allowed" }),
    }));
    const userJwt = await createSessionToken(userId);
    failUserSnapshotPut = true;
    const failedProfileRes = await profileApp.request(`${TEST_ORIGIN}/api/profile`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${userJwt}`,
      },
      body: JSON.stringify({ displayName: "Updated Name", handle: "updatedname" }),
    });
    expect(failedProfileRes.status).toBe(503);
    expect(await failedProfileRes.json()).toMatchObject({
      code: "AUTH_STATE_UNAVAILABLE",
      retryable: true,
    });
    await flushPendingCloudDispatches();
    expect(enqueuedMessages.length).toBeGreaterThanOrEqual(1);
    const reconcileEnvelope = parseAsyncJobEnvelope(enqueuedMessages[enqueuedMessages.length - 1]!.body);
    expect(reconcileEnvelope).toMatchObject({
      kind: "auth_state_snapshot_sync",
      targetId: userId,
    });

    // Once DynamoDB recovers, running the durable reconciliation job updates the snapshot cleanly!
    failUserSnapshotPut = false;
    await executeAsyncJob(db, reconcileEnvelope!, { runtime: "lambda" });
    const reconciledSnap = await base.getUserSnapshot(userId);
    expect(reconciledSnap?.displayName).toBe("Updated Name");
    expect(reconciledSnap?.handle).toBe("updatedname");

    // 3. SEC-4b: POST /api/auth/legal-acceptance returns 503 + enqueues reconciliation when DynamoDB write fails
    const pendingUserId = randomUUID();
    await db.insert(schema.users).values({
      id: pendingUserId,
      displayName: "Pending Legal",
      handle: "pendinglegal",
    });
    await syncUserAuthSnapshotToCloud(db, pendingUserId);
    const pendingJwt = await createSessionToken(pendingUserId);

    const beforeQueueCount = enqueuedMessages.length;
    failUserSnapshotPut = true;
    const failedLegalRes = await loginApp.request(`${TEST_ORIGIN}/api/auth/legal-acceptance`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${pendingJwt}`,
      },
      body: JSON.stringify({
        acceptTerms: true,
        termsVersion: CURRENT_TERMS_VERSION,
        privacyVersion: CURRENT_PRIVACY_VERSION,
        deploymentSha: TEST_DEPLOY_SHA,
      }),
    });
    expect(failedLegalRes.status).toBe(503);
    await flushPendingCloudDispatches();
    expect(enqueuedMessages.length).toBe(beforeQueueCount + 1);
    const legalEnvelope = parseAsyncJobEnvelope(enqueuedMessages[enqueuedMessages.length - 1]!.body);
    expect(legalEnvelope).toMatchObject({
      kind: "auth_state_snapshot_sync",
      targetId: pendingUserId,
    });

    failUserSnapshotPut = false;
    await executeAsyncJob(db, legalEnvelope!, { runtime: "lambda" });
    const legalSnap = await base.getUserSnapshot(pendingUserId);
    expect(legalSnap?.legalAcceptance?.termsVersion).toBe(CURRENT_TERMS_VERSION);
  });

  test("failed getUserSnapshot read during unban and backfill never zeroes revokedBeforeMs (RUN-6)", async () => {
    const db = await setupTestDB();
    await seedRBAC(db);
    const adminId = randomUUID();
    const userId = randomUUID();
    await db.insert(schema.users).values([
      { id: adminId, displayName: "Admin", handle: "adminrun6" },
      { id: userId, displayName: "User", handle: "userrun6" },
    ]);
    const [sysopRole] = await db.select().from(schema.roles).where(eq(schema.roles.name, "sysop"));
    await db.insert(schema.userRoles).values({ userId: adminId, roleId: sysopRole!.id, grantedBy: "test" });

    const base = createInMemoryCloudAuthStateTransport();
    let failGetUser = false;
    const flaky: CloudAuthStateTransport = {
      ...base,
      async getUserSnapshot(id) {
        if (failGetUser && id === userId) {
          throw new DynamoAuthUnavailableError("Transient DynamoDB read failure");
        }
        return base.getUserSnapshot(id);
      },
    };
    setCloudAuthStateTransportForTests(flaky);

    const banMs = Date.now();
    await db.transaction((tx) => banAccountInTransaction(tx, { userId, actorId: adminId, reason: "ban" }));
    await syncUserAuthSnapshotToCloud(db, userId, { revokedBeforeMs: banMs });
    expect((await base.getUserSnapshot(userId))?.revokedBeforeMs).toBeGreaterThanOrEqual(banMs);

    // Unban in Postgres (clears users.bannedAt), then fail DynamoDB read during sync AND backfill
    await db.transaction((tx) => unbanAccountInTransaction(tx, { userId, actorId: adminId }));
    failGetUser = true;
    await expect(syncUserAuthSnapshotToCloud(db, userId, { enqueueReconciliationOnFailure: false }))
      .rejects.toBeInstanceOf(DynamoAuthUnavailableError);
    await expect(backfillCloudAuthStateFromDb(db, { reconcile: true }))
      .rejects.toBeInstanceOf(DynamoAuthUnavailableError);

    // Watermark in DynamoDB MUST still be intact (>= banMs), never overwritten with 0!
    failGetUser = false;
    expect((await base.getUserSnapshot(userId))?.revokedBeforeMs).toBeGreaterThanOrEqual(banMs);

    // Retrying sync once read recovers preserves revokedBeforeMs while clearing bannedAt
    await syncUserAuthSnapshotToCloud(db, userId);
    const finalSnap = await base.getUserSnapshot(userId);
    expect(finalSnap?.bannedAt).toBeNull();
    expect(finalSnap?.revokedBeforeMs).toBeGreaterThanOrEqual(banMs);
  });

  test("owner-learning multi-client active grants (RUN-9), multiple pending offers + concurrent offer version (RUN-10), strict backfill failure (RUN-11), and pending-offer wake exception (WEB-9)", async () => {
    const db = await setupTestDB();
    await seedRBAC(db);
    const userId = randomUUID();
    const agentId = randomUUID();
    await db.insert(schema.users).values({
      id: userId,
      displayName: "Owner Learning User",
      handle: "oluser",
    });
    await recordCurrentLegalAcceptance(db, userId, "account_creation", TEST_DEPLOY_SHA);
    await db.insert(schema.agentProfiles).values({
      id: agentId,
      userId,
      name: "Agent Alpha",
      personality: "Curious strategist",
    });

    const review1Id = randomUUID();
    const review2Id = randomUUID();
    const t0 = new Date("2026-12-19T00:00:00.000Z");
    const t1 = new Date("2026-12-19T00:01:00.000Z");
    await db.insert(schema.agentLearningReviews).values([
      {
        id: review1Id,
        ownerUserId: userId,
        agentProfileId: agentId,
        reviewedRevisionId: "rev-1",
        selectedGameFingerprint: "fp-1",
        startIdempotencyKey: "idem-1",
        eligibilityPolicyVersion: "v1",
        evidenceVersion: "v1",
        reviewerVersion: "v1",
        promptVersion: "v1",
        schemaVersion: "v1",
        providerPolicyVersion: "v1",
        selectedModel: "gpt-5",
        analysisTrack: "evidence_rich",
        analysisStatus: "queued",
        stage: "evidence_ready",
        resolution: "declined",
        resolvedAt: t0.toISOString(),
      },
      {
        id: review2Id,
        ownerUserId: userId,
        agentProfileId: agentId,
        reviewedRevisionId: "rev-2",
        selectedGameFingerprint: "fp-2",
        startIdempotencyKey: "idem-2",
        eligibilityPolicyVersion: "v1",
        evidenceVersion: "v1",
        reviewerVersion: "v1",
        promptVersion: "v1",
        schemaVersion: "v1",
        providerPolicyVersion: "v1",
        selectedModel: "gpt-5",
        analysisTrack: "evidence_rich",
        analysisStatus: "queued",
        stage: "evidence_ready",
      },
    ]);
    await db.insert(schema.agentLearningEvents).values([
      {
        id: randomUUID(),
        ownerUserId: userId,
        reviewId: review1Id,
        agentProfileId: agentId,
        kind: "mcp_offer_viewed",
        payload: { connectionState: "not_connected" },
        occurredAt: t0.toISOString(),
      },
      {
        id: randomUUID(),
        ownerUserId: userId,
        reviewId: review2Id,
        agentProfileId: agentId,
        kind: "mcp_offer_viewed",
        payload: { connectionState: "not_connected" },
        occurredAt: t1.toISOString(),
      },
    ]);

    // RUN-11: failing pending-offer write during backfill aborts BEFORE markSeeded, then recovers on retry!
    const base = createInMemoryCloudAuthStateTransport();
    let failPendingWrite = true;
    const transport: CloudAuthStateTransport = {
      ...base,
      async setOwnerLearningPendingOffer(uid, version, updatedAtMs, ttl) {
        if (failPendingWrite) throw new DynamoAuthUnavailableError("Simulated pending offer write failure");
        return base.setOwnerLearningPendingOffer(uid, version, updatedAtMs, ttl);
      },
    };
    setCloudAuthStateTransportForTests(transport);
    await expect(backfillCloudAuthStateFromDb(db)).rejects.toBeInstanceOf(DynamoAuthUnavailableError);
    expect(await base.isSeeded()).toBe(false);

    failPendingWrite = false;
    const backfillSummary = await backfillCloudAuthStateFromDb(db);
    expect(await base.isSeeded()).toBe(true);
    expect(backfillSummary.pendingOwnerLearningOffers).toBe(1);
    expect(await base.getOwnerLearningPendingOfferVersion(userId)).toBeTruthy();

    // RUN-9: two MCP clients with qualifying scopes -> revoking one keeps connected, revoking second flips to not_connected!
    const app = new Hono();
    let ensureReadyCalls = 0;
    const ensureReady = async () => {
      ensureReadyCalls += 1;
      return "woken" as const;
    };
    app.route("/", createMcpOAuthRoutes(db, () => undefined, { ensureDatabaseReady: ensureReady }));
    app.route("/", createMcpRoutes(db, { auditLogger: () => undefined, ensureDatabaseReady: ensureReady }));
    app.route("/", createOwnerLearningRoutes(db));

    const userJwt = await createSessionToken(userId);
    const verifier = "ol-verifier-value-at-least-43-characters-long-12345678";
    const issueClientGrant = async (clientName: string) => {
      const reg = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: clientName,
          redirect_uris: ["http://127.0.0.1:43333/cb"],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          scope: "agents:read games:read",
        }),
      });
      const clientId = ((await reg.json()) as { client_id: string }).client_id;
      const authRes = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${userJwt}` },
        body: JSON.stringify({
          response_type: "code",
          client_id: clientId,
          redirect_uri: "http://127.0.0.1:43333/cb",
          resource: TEST_RESOURCE,
          scope: "agents:read games:read",
          selected_scope: "agents:read games:read",
          decision: "approve",
          state: `st-${clientName}`,
          code_challenge: pkceChallenge(verifier),
          code_challenge_method: "S256",
        }),
      });
      const code = new URL(((await authRes.json()) as { redirectTo: string }).redirectTo).searchParams.get("code")!;
      const tokRes = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          code,
          redirect_uri: "http://127.0.0.1:43333/cb",
          resource: TEST_RESOURCE,
          client_id: clientId,
          code_verifier: verifier,
        }),
      });
      return {
        clientId,
        ...((await tokRes.json()) as { access_token: string; refresh_token: string }),
      };
    };

    const clientA = await issueClientGrant("Client A");
    const clientB = await issueClientGrant("Client B");

    const checkConnectionState = async () => {
      const res = await app.request(`${TEST_ORIGIN}/api/agent-learning/eligible-inputs`, {
        headers: { Authorization: `Bearer ${userJwt}` },
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { mcp: { connectionState: string } }).mcp.connectionState;
    };
    expect(await checkConnectionState()).toBe("connected");

    // Revoke Client B only -> Client A MUST keep connectionState = "connected"!
    await app.request(`${TEST_ORIGIN}/api/oauth/mcp/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: clientB.refresh_token, client_id: clientB.clientId }),
    });
    expect(await checkConnectionState()).toBe("connected");

    // RUN-10 & WEB-9: Two pending offers exist.
    // First MCP ping wakes DB to match review2, sees review1 still pending, and RETAINS the pending marker!
    const ping1 = await app.request(`${TEST_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${clientA.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(ping1.status).toBe(200);
    expect(ensureReadyCalls).toBe(1);
    expect(await base.getOwnerLearningPendingOfferVersion(userId)).toBeTruthy();

    // Second MCP ping wakes DB to match review1, sees NO remaining pending offers, and CLEARS the marker!
    const ping2 = await app.request(`${TEST_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${clientA.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    expect(ping2.status).toBe(200);
    expect(ensureReadyCalls).toBe(2);
    expect(await base.getOwnerLearningPendingOfferVersion(userId)).toBeNull();

    // Third MCP ping now runs with ZERO DB wakes!
    const ping3 = await app.request(`${TEST_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${clientA.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
    });
    expect(ping3.status).toBe(200);
    expect(ensureReadyCalls).toBe(2);

    // Verify BOTH reviews received their mcp_connected events in Postgres
    const connectedRows = await db
      .select({ reviewId: schema.agentLearningEvents.reviewId })
      .from(schema.agentLearningEvents)
      .where(and(
        eq(schema.agentLearningEvents.ownerUserId, userId),
        eq(schema.agentLearningEvents.kind, "mcp_connected"),
      ));
    expect(new Set(connectedRows.map((row) => row.reviewId))).toEqual(new Set([review1Id, review2Id]));

    // RUN-10 concurrent offer creation: conditional delete with stale markerVersion preserves newer offer!
    await recordOwnerLearningPendingOfferInCloud(userId);
    const oldVersion = (await base.getOwnerLearningPendingOfferVersion(userId))!;
    await recordOwnerLearningPendingOfferInCloud(userId);
    const newVersion = (await base.getOwnerLearningPendingOfferVersion(userId))!;
    expect(newVersion).not.toBe(oldVersion);
    await base.clearOwnerLearningPendingOfferIfVersion(userId, oldVersion);
    expect(await base.getOwnerLearningPendingOfferVersion(userId)).toBe(newVersion);
    await base.clearOwnerLearningPendingOfferIfVersion(userId, newVersion);
    expect(await base.getOwnerLearningPendingOfferVersion(userId)).toBeNull();

    // Revoke Client A -> now connectionState transitions to "not_connected"!
    await app.request(`${TEST_ORIGIN}/api/oauth/mcp/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: clientA.refresh_token, client_id: clientA.clientId }),
    });
    expect(await checkConnectionState()).toBe("not_connected");

    // RUN-8: successful cold read of influence-game://deployed/games wakes DB and sets X-House-Db-State: woken
    const clientC = await issueClientGrant("Client C");
    let coldResourceProbes = 0;
    const coldWake = createDatabaseWakeController(
      {
        async execute() {
          coldResourceProbes += 1;
          return [{ "?column?": 1 }];
        },
      } as unknown as Pick<DrizzleDB, "execute">,
      { enabled: true, initialDelayMs: 1, maxDelayMs: 2, sleep: async () => undefined },
    );
    const coldApp = new Hono();
    coldApp.use("*", coldWake.middleware);
    coldApp.route("/", createMcpRoutes(db, {
      auditLogger: () => undefined,
      ensureDatabaseReady: () => coldWake.ensureReady(),
    }));
    const coldResourceRes = await coldApp.request(`${TEST_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${clientC.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "resources/read",
        params: { uri: "influence-game://deployed/games" },
      }),
    });
    expect(coldResourceRes.status).toBe(200);
    expect(coldResourceRes.headers.get(DATABASE_STATE_HEADER)).toBe("woken");
    expect(coldResourceProbes).toBe(1);
    const coldResourceBody = await coldResourceRes.json() as {
      result?: { contents?: Array<{ uri: string; text?: string }> };
      error?: unknown;
    };
    expect(coldResourceBody.error).toBeUndefined();
    expect(coldResourceBody.result?.contents?.[0]?.uri).toBe("influence-game://deployed/games");
  });

  test("prevents stale snapshot overwrites across concurrent reconciliation, backfill, and login races (SEC-6, RUN-14)", async () => {
    const db = await setupTestDB();
    await seedRBAC(db);
    const userId = randomUUID();
    await db.insert(schema.users).values({
      id: userId,
      displayName: "Initial Name",
      handle: "initialname",
    });
    await recordCurrentLegalAcceptance(db, userId, "account_creation", TEST_DEPLOY_SHA);
    await db.insert(schema.authenticationCredentials).values({
      id: randomUUID(),
      userId,
      provider: "clerk",
      providerSubject: `clerk-sec6-${userId}`,
    });
    await db.insert(schema.verifiedEmailClaims).values({
      emailHash: hashAccountEmail("sec6@example.com"),
      userId,
      state: "active",
    });

    const base = createInMemoryCloudAuthStateTransport();
    let pauseNextPutWithName: string | null = null;
    let onPutPaused: (() => void) | null = null;
    const pauseGate: { release: (() => void) | null } = { release: null };

    const barrierTransport: CloudAuthStateTransport = {
      ...base,
      async putUserSnapshot(snapshot, options) {
        if (pauseNextPutWithName && snapshot.displayName === pauseNextPutWithName) {
          pauseNextPutWithName = null;
          const gate = new Promise<void>((resolve) => {
            pauseGate.release = resolve;
          });
          onPutPaused?.();
          await gate;
        }
        return base.putUserSnapshot(snapshot, options);
      },
    };
    setCloudAuthStateTransportForTests(barrierTransport);
    await base.markSeeded(Date.now());

    const initialSnap = await syncUserAuthSnapshotToCloud(db, userId);
    expect(initialSnap?.revision).toBe(1);
    expect(initialSnap?.displayName).toBe("Initial Name");

    const profileApp = new Hono();
    profileApp.route("/", createProfileRoutes(db, {
      moderatePublicIdentity: async () => ({ status: "allowed" }),
    }));
    const userJwt = await createSessionToken(userId);

    // (a) Reconciliation worker reads "Initial Name" and pauses before putUserSnapshot while
    //     PATCH /api/profile commits "Fresh Profile" (rev 2) -> reconciliation hits revision
    //     conflict, reloads authoritative PG, and MUST preserve "Fresh Profile"!
    let pausedResolve!: () => void;
    let pausedPromise = new Promise<void>((resolve) => {
      pausedResolve = resolve;
    });
    pauseNextPutWithName = "Initial Name";
    onPutPaused = pausedResolve;

    const reconcilePromise = executeAsyncJob(
      db,
      {
        schema: "house.async-job.v1",
        kind: "auth_state_snapshot_sync",
        targetId: userId,
      },
      { runtime: "lambda" },
    );
    await pausedPromise;

    const patchRes = await profileApp.request(`${TEST_ORIGIN}/api/profile`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${userJwt}`,
      },
      body: JSON.stringify({ displayName: "Fresh Profile", handle: "freshprofile" }),
    });
    expect(patchRes.status).toBe(200);
    expect((await base.getUserSnapshot(userId))?.displayName).toBe("Fresh Profile");

    pauseGate.release?.();
    await reconcilePromise;
    const afterReconcile = await base.getUserSnapshot(userId);
    expect(afterReconcile?.displayName).toBe("Fresh Profile");
    expect(afterReconcile?.handle).toBe("freshprofile");
    expect(afterReconcile?.revision).toBeGreaterThanOrEqual(2);

    // (b) Backfill reads "Fresh Profile" and pauses before putUserSnapshot while a live update
    //     commits "Live Update" -> backfill conflict-retries and preserves "Live Update"!
    pausedPromise = new Promise<void>((resolve) => {
      pausedResolve = resolve;
    });
    pauseNextPutWithName = "Fresh Profile";
    onPutPaused = pausedResolve;

    const backfillPromise = backfillCloudAuthStateFromDb(db, { reconcile: true });
    await pausedPromise;

    await db
      .update(schema.users)
      .set({ displayName: "Live Update", handle: "liveupdate" })
      .where(eq(schema.users.id, userId));
    await syncUserAuthSnapshotToCloud(db, userId);
    expect((await base.getUserSnapshot(userId))?.displayName).toBe("Live Update");

    pauseGate.release?.();
    await backfillPromise;
    const afterBackfill = await base.getUserSnapshot(userId);
    expect(afterBackfill?.displayName).toBe("Live Update");
    expect(afterBackfill?.handle).toBe("liveupdate");

    // (c) Login sync pauses after reading "Live Update" while a concurrent profile edit commits
    //     "Post Login Race" -> login's snapshot sync reloads PG and preserves "Post Login Race"!
    const loginApp = new Hono();
    loginApp.route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      clerkVerifier: {
        provider: "clerk",
        verify: async () => ({
          status: "verified",
          evidence: {
            provider: "clerk",
            subject: `clerk-sec6-${userId}`,
            owner: {
              kind: "email",
              normalizedEmail: "sec6@example.com",
            },
            productWalletAddress: null,
          },
        }),
      },
    }));

    pausedPromise = new Promise<void>((resolve) => {
      pausedResolve = resolve;
    });
    pauseNextPutWithName = "Live Update";
    onPutPaused = pausedResolve;

    const loginPromise = loginApp.request(`${TEST_ORIGIN}/api/auth/managed/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify({ token: "valid-clerk-token" }),
    });
    await pausedPromise;

    await db
      .update(schema.users)
      .set({ displayName: "Post Login Race", handle: "postloginrace" })
      .where(eq(schema.users.id, userId));
    await syncUserAuthSnapshotToCloud(db, userId);

    pauseGate.release?.();
    const loginRes = await loginPromise;
    expect(loginRes.status).toBe(200);
    const afterLogin = await base.getUserSnapshot(userId);
    expect(afterLogin?.displayName).toBe("Post Login Race");
    expect(afterLogin?.handle).toBe("postloginrace");
  });

  test("PostgreSQL refresh rotation reads a fresh post-lock clock so out-of-order tabs stay within grace without revoking the family (SEC-7)", async () => {
    const db = await setupTestDB();
    await seedRBAC(db);
    setCloudAuthStateTransportForTests(null);

    const userId = randomUUID();
    await db.insert(schema.users).values({
      id: userId,
      displayName: "PG Race User",
      handle: "pgraceuser",
    });
    await recordCurrentLegalAcceptance(db, userId, "account_creation", TEST_DEPLOY_SHA);

    const issuedAtMs = 1_700_000_000_000;
    const issued = await issueWebSessionRefreshToken(db, userId, {
      authenticatedAt: new Date(issuedAtMs),
      now: new Date(issuedAtMs),
    });

    // Tab B acquires the PG family lock with a later timestamp (+6.5s, exceeding the 5s skew
    // tolerance so an earlier-started Tab A using a stale pre-lock clock would compute -6.5s
    // and wrongly revoke the entire family!).
    let tabBClockMs = issuedAtMs + 6_500;
    let tabAClockMs = issuedAtMs;
    let signalTabBInsideLock!: () => void;
    const tabBInsideLock = new Promise<void>((resolve) => {
      signalTabBInsideLock = resolve;
    });
    let releaseTabB!: () => void;
    const tabBGate = new Promise<void>((resolve) => {
      releaseTabB = resolve;
    });

    const tabBPromise = rotateWebSessionRefreshToken(db, issued.refreshToken, {
      nowFn: () => tabBClockMs,
      issueSession: async (tx, account, options) => {
        signalTabBInsideLock();
        await tabBGate;
        return issueInfluenceSession(tx, account, options);
      },
    });

    await tabBInsideLock;

    // Start Tab A while clock is still at issuedAtMs (pre-lock). It blocks on the PG family lock.
    const tabAPromise = rotateWebSessionRefreshToken(db, issued.refreshToken, {
      nowFn: () => tabAClockMs,
    });

    // Let Tab A enter the transaction and queue behind Tab B's advisory family lock.
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Advance Tab A's wall clock to +7.0s (500ms after Tab B's replacement) and release Tab B.
    tabAClockMs = issuedAtMs + 7_000;
    releaseTabB();

    const [tabB, tabA] = await Promise.all([tabBPromise, tabAPromise]);
    expect(tabB.status).toBe("ok");
    if (tabB.status !== "ok" || !tabB.refreshToken) {
      throw new Error("Expected Tab B to rotate and return a replacement refresh token");
    }
    expect(tabA.status).toBe("ok");
    if (tabA.status !== "ok") {
      throw new Error("Expected out-of-order Tab A to stay inside the post-lock grace window");
    }
    expect(tabA.refreshToken).toBeNull();

    // Tab B's winning rotated refresh token MUST still succeed on the next rotation!
    tabBClockMs = issuedAtMs + 8_000;
    const followUp = await rotateWebSessionRefreshToken(db, tabB.refreshToken, {
      nowFn: () => tabBClockMs,
    });
    expect(followUp.status).toBe("ok");
  });

  test("owner-learning grant version CAS preserves concurrent additions, prevents ABA delete-recreate overwrites, and uses TTL-aware conditional insert (SEC-8, RUN-15)", async () => {
    const base = createInMemoryCloudAuthStateTransport();
    const userId = randomUUID();
    const nowMs = Date.now();
    const expIso = new Date(nowMs + 3_600_000).toISOString();
    const expTtl = Math.ceil((nowMs + 3_600_000) / 1000) + 3600;

    const seedLiveAccessToken = async (uid: string, id: string, familyId: string) => {
      const tokenHash = hashOpaqueSecret(`raw-${uid}-${id}`);
      await base.putMcpFamily(
        { familyId, userId: uid, revokedAt: null, createdAtMs: nowMs },
        expTtl,
      );
      await base.putMcpAccessToken(
        {
          id,
          tokenHash,
          userId: uid,
          walletAddress: null,
          clientId: "client-cas",
          resourceUri: TEST_RESOURCE,
          scope: "agents:read games:read",
          audience: MCP_OAUTH_AUDIENCE,
          purpose: MCP_OAUTH_PURPOSE,
          refreshTokenId: null,
          refreshTokenFamilyId: familyId,
          expiresAt: expIso,
          revokedAt: null,
          createdAtMs: nowMs,
        },
        expTtl,
      );
      return tokenHash;
    };

    const hash1 = await seedLiveAccessToken(userId, "grant-1", "fam-1");
    const hash2 = await seedLiveAccessToken(userId, "grant-2", "fam-2");

    // (a) Simultaneous additions: both read null at a 2-party barrier before either writes!
    let reads = 0;
    let releaseBothReads!: () => void;
    const readBarrier = new Promise<void>((resolve) => {
      releaseBothReads = resolve;
    });
    const concurrentAddTransport: CloudAuthStateTransport = {
      ...base,
      async getOwnerLearningActiveMcp(uid) {
        const res = await base.getOwnerLearningActiveMcp(uid);
        if (reads < 2) {
          reads += 1;
          if (reads === 2) releaseBothReads();
          await readBarrier;
        }
        return res;
      },
    };
    setCloudAuthStateTransportForTests(concurrentAddTransport);

    await Promise.all([
      recordOwnerLearningActiveMcpGrantInCloud(userId, "grant-1", hash1, "fam-1", "agents:read games:read", expIso, {
        nowMs,
        strict: true,
      }),
      recordOwnerLearningActiveMcpGrantInCloud(userId, "grant-2", hash2, "fam-2", "agents:read games:read", expIso, {
        nowMs,
        strict: true,
      }),
    ]);

    const afterConcurrentAdds = await base.getOwnerLearningActiveMcp(userId);
    expect(afterConcurrentAdds?.version.length).toBeGreaterThan(0);
    expect(Object.keys(afterConcurrentAdds?.grants ?? {}).sort()).toEqual(["at:grant-1", "at:grant-2"]);

    // (b) Concurrent remove-vs-add + ABA delete-and-recreate test (SEC-8, RUN-15):
    //     Writer 1 reads version vA containing grant-1 and pauses right before conditional write.
    //     Meanwhile, grant-1 is removed AND the marker is physically deleted & recreated with grant-3
    //     under a brand-new unique UUID version vC !== vA. Writer 1 resumes -> conditional write
    //     for vA MUST fail, retry against vC, and keep grant-3 alive without restoring grant-1!
    const userId2 = randomUUID();
    const u2Hash1 = await seedLiveAccessToken(userId2, "grant-1", "fam-1");
    const u2Hash2 = await seedLiveAccessToken(userId2, "grant-2", "fam-2");
    const u2Hash3 = await seedLiveAccessToken(userId2, "grant-3", "fam-3");

    setCloudAuthStateTransportForTests(base);
    await recordOwnerLearningActiveMcpGrantInCloud(userId2, "grant-1", u2Hash1, "fam-1", "agents:read games:read", expIso, {
      nowMs,
      strict: true,
    });
    const versionA = (await base.getOwnerLearningActiveMcp(userId2))!.version;
    expect(versionA.length).toBeGreaterThan(0);

    let signalWriter1BeforePut!: () => void;
    const writer1BeforePut = new Promise<void>((resolve) => {
      signalWriter1BeforePut = resolve;
    });
    let releaseWriter1!: () => void;
    const writer1Gate = new Promise<void>((resolve) => {
      releaseWriter1 = resolve;
    });
    let pausedWriter1Once = false;
    const abaTransport: CloudAuthStateTransport = {
      ...base,
      async setOwnerLearningActiveMcp(marker, ttl, putOptions) {
        if (!pausedWriter1Once && marker.userId === userId2 && putOptions?.expectedVersion === versionA && marker.grants["at:grant-2"]) {
          pausedWriter1Once = true;
          signalWriter1BeforePut();
          await writer1Gate;
        }
        return base.setOwnerLearningActiveMcp(marker, ttl, putOptions);
      },
    };
    setCloudAuthStateTransportForTests(abaTransport);

    // Start Writer 1 adding grant-2 (which observed versionA with grant-1).
    const writer1Promise = recordOwnerLearningActiveMcpGrantInCloud(
      userId2,
      "grant-2",
      u2Hash2,
      "fam-2",
      "agents:read games:read",
      expIso,
      { nowMs, strict: true },
    );
    await writer1BeforePut;

    // Remove grant-1 (writing an empty versioned marker), ALSO force physical item delete to prove
    // recreate cannot reuse versionA, then add grant-3!
    await removeOwnerLearningActiveMcpAccessGrantInCloud(userId2, "grant-1", nowMs, { strict: true });
    const afterRemove = await base.getOwnerLearningActiveMcp(userId2);
    expect(afterRemove).not.toBeNull();
    expect(afterRemove!.grants).toEqual({});
    expect(afterRemove!.version).not.toBe(versionA);

    await base.clearOwnerLearningActiveMcp(userId2);
    await recordOwnerLearningActiveMcpGrantInCloud(
      userId2,
      "grant-3",
      u2Hash3,
      "fam-3",
      "agents:read games:read",
      expIso,
      { nowMs, strict: true },
    );
    const versionC = (await base.getOwnerLearningActiveMcp(userId2))!.version;
    expect(versionC).not.toBe(versionA);

    // Release Writer 1: its stale expectedVersion=versionA MUST fail CAS, retry on versionC,
    // and preserve grant-3 alongside grant-2 without restoring grant-1!
    releaseWriter1();
    await writer1Promise;

    const afterAba = await base.getOwnerLearningActiveMcp(userId2);
    expect(Object.keys(afterAba?.grants ?? {}).sort()).toEqual(["at:grant-2", "at:grant-3"]);

    // (c) SigV4 transport emits TTL-aware ConditionExpression for expectedVersion: null so
    //     unreaped expired DynamoDB TTL items never block fresh grants.
    const capturedBodies: Array<Record<string, unknown>> = [];
    const sigv4 = createAwsSigV4AuthStateTransport(
      { tableName: "HouseAuthState-test", region: "us-west-1" },
      {
        resolveCredentials: TEST_AWS_CREDENTIALS,
        fetchFn: (async (_input: unknown, init?: RequestInit) => {
          capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response(JSON.stringify({}), { status: 200 });
        }) as unknown as typeof fetch,
      },
    );
    const created = await sigv4.setOwnerLearningActiveMcp(
      {
        userId: userId2,
        version: "ver-fresh-1",
        grants: { "at:grant-3": { expiresAtMs: nowMs + 3_600_000, familyId: "fam-3" } },
      },
      Math.floor(nowMs / 1000) + 3600,
      { expectedVersion: null },
    );
    expect(created).toBe(true);
    expect(capturedBodies[0]?.ConditionExpression).toBe("attribute_not_exists(pk) OR #ttl <= :nowSeconds");
  });

  test("coordinated pre-seed cutover prevents double code consumption and dropped tokens across interleaved exchange/backfill orderings (RUN-13)", async () => {
    const db = await setupTestDB();
    await seedRBAC(db);
    const userId = randomUUID();
    await db.insert(schema.users).values({
      id: userId,
      displayName: "Cutover User",
      handle: "cutoveruser",
    });
    await recordCurrentLegalAcceptance(db, userId, "account_creation", TEST_DEPLOY_SHA);

    // Register client and issue TWO authorization codes while DynamoDB transport is inactive
    // (simulating pre-deployment PostgreSQL-only state before cutover).
    setCloudAuthStateTransportForTests(null);
    const reg = await registerMcpOAuthClient(db, {
      client_name: "Cutover Client",
      redirect_uris: ["http://127.0.0.1:44444/cb"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "agents:read games:read",
    });
    const clientId = reg.body.client_id as string;
    const verifier = "cutover-verifier-at-least-43-characters-long-1234567890";

    const issuePgOnlyCode = async (state: string) => {
      const auth = await authorizeMcpOAuth(db, { id: userId, walletAddress: null, displayName: "Cutover User" }, {
        response_type: "code",
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:44444/cb",
        resource: TEST_RESOURCE,
        scope: "agents:read games:read",
        selected_scope: "agents:read games:read",
        decision: "approve",
        state,
        code_challenge: pkceChallenge(verifier),
        code_challenge_method: "S256",
      });
      return new URL(auth.body.redirectTo as string).searchParams.get("code")!;
    };

    // Order A: Backfill reads unused codeA from PG and pauses BEFORE its putMcpAuthorizationCodeIfAbsent.
    // While paused, live pre-seed exchangeMcpOAuthCode lazily imports codeA and atomically consumes it
    // in DynamoDB. Backfill then resumes and calls markSeeded().
    const codeA = await issuePgOnlyCode("order-a");
    const codeAHash = hashOpaqueSecret(codeA);

    const baseA = createInMemoryCloudAuthStateTransport();
    let signalBackfillAtCodeA!: () => void;
    const backfillAtCodeA = new Promise<void>((resolve) => {
      signalBackfillAtCodeA = resolve;
    });
    let releaseBackfillA!: () => void;
    const backfillGateA = new Promise<void>((resolve) => {
      releaseBackfillA = resolve;
    });
    let pausedOrderAOnce = false;

    const transportA: CloudAuthStateTransport = {
      ...baseA,
      async putMcpAuthorizationCodeIfAbsent(code, ttl) {
        if (!pausedOrderAOnce && code.codeHash === codeAHash) {
          pausedOrderAOnce = true;
          signalBackfillAtCodeA();
          await backfillGateA;
        }
        return baseA.putMcpAuthorizationCodeIfAbsent(code, ttl);
      },
    };
    setCloudAuthStateTransportForTests(transportA);

    const backfillAPromise = backfillCloudAuthStateFromDb(db);
    await backfillAtCodeA;

    const exchangeA = await exchangeMcpOAuthCode(db, {
      grant_type: "authorization_code",
      code: codeA,
      redirect_uri: "http://127.0.0.1:44444/cb",
      resource: TEST_RESOURCE,
      client_id: clientId,
      code_verifier: verifier,
    });
    expect(exchangeA.status).toBe(200);
    const accessA = exchangeA.body.access_token as string;
    const refreshA = exchangeA.body.refresh_token as string;

    releaseBackfillA();
    await backfillAPromise;
    expect(await baseA.isSeeded()).toBe(true);

    // Post-seed checks with ZERO PostgreSQL access:
    // 1. Replaying codeA MUST fail (stale unused PG snapshot could NOT overwrite usedAt!).
    const replayA = await exchangeMcpOAuthCode(makeUnreachableDb(), {
      grant_type: "authorization_code",
      code: codeA,
      redirect_uri: "http://127.0.0.1:44444/cb",
      resource: TEST_RESOURCE,
      client_id: clientId,
      code_verifier: verifier,
    });
    expect(replayA.status).toBe(400);

    // 2. Returned access token works on /mcp with ZERO DB access.
    const zeroDbMcpApp = new Hono();
    zeroDbMcpApp.route("/", createMcpRoutes(makeUnreachableDb(), { auditLogger: () => undefined }));
    const pingA = await zeroDbMcpApp.request(`${TEST_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${accessA}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(pingA.status).toBe(200);

    // 3. Returned refresh token rotates cleanly with ZERO DB access.
    const rotateA = await exchangeMcpOAuthCode(makeUnreachableDb(), {
      grant_type: "refresh_token",
      refresh_token: refreshA,
      client_id: clientId,
    });
    expect(rotateA.status).toBe(200);

    // Order B: Live exchange passes initial DynamoDB miss and pauses BEFORE its putMcpAuthorizationCodeIfAbsent,
    // while backfill inserts unused codeB into DynamoDB and marks seeded. Live exchange resumes and
    // delegates atomically to DynamoDB!
    setCloudAuthStateTransportForTests(null);
    const codeB = await issuePgOnlyCode("order-b");
    const codeBHash = hashOpaqueSecret(codeB);

    const baseB = createInMemoryCloudAuthStateTransport();
    let signalExchangeClaimB!: () => void;
    const exchangeClaimB = new Promise<void>((resolve) => {
      signalExchangeClaimB = resolve;
    });
    let releaseExchangeClaimB!: () => void;
    const exchangeClaimGateB = new Promise<void>((resolve) => {
      releaseExchangeClaimB = resolve;
    });
    let pausedOrderBOnce = false;

    const transportB: CloudAuthStateTransport = {
      ...baseB,
      async putMcpAuthorizationCodeIfAbsent(code, ttl) {
        if (!pausedOrderBOnce && code.codeHash === codeBHash) {
          pausedOrderBOnce = true;
          signalExchangeClaimB();
          await exchangeClaimGateB;
        }
        return baseB.putMcpAuthorizationCodeIfAbsent(code, ttl);
      },
    };
    setCloudAuthStateTransportForTests(transportB);

    const exchangeBPromise = exchangeMcpOAuthCode(db, {
      grant_type: "authorization_code",
      code: codeB,
      redirect_uri: "http://127.0.0.1:44444/cb",
      resource: TEST_RESOURCE,
      client_id: clientId,
      code_verifier: verifier,
    });
    await exchangeClaimB;

    // Backfill now inserts codeB (unused) and completes seeding while live exchange is paused!
    await backfillCloudAuthStateFromDb(db);
    expect(await baseB.isSeeded()).toBe(true);

    releaseExchangeClaimB();
    const exchangeB = await exchangeBPromise;
    expect(exchangeB.status).toBe(200);
    const accessB = exchangeB.body.access_token as string;

    // Replaying codeB MUST fail, and accessB MUST work against zero-DB /mcp!
    const replayB = await exchangeMcpOAuthCode(makeUnreachableDb(), {
      grant_type: "authorization_code",
      code: codeB,
      redirect_uri: "http://127.0.0.1:44444/cb",
      resource: TEST_RESOURCE,
      client_id: clientId,
      code_verifier: verifier,
    });
    expect(replayB.status).toBe(400);

    const pingB = await zeroDbMcpApp.request(`${TEST_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${accessB}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    expect(pingB.status).toBe(200);

    // Order C (RUN-13 pre-seed introspection vs live family revocation):
    // Pause backfill BETWEEN refresh-token import and access-token import, revoke the refresh
    // token live in DynamoDB, and assert introspectMcpAccessToken immediately returns active:false!
    setCloudAuthStateTransportForTests(null);
    const codeC = await issuePgOnlyCode("order-c");
    const pgExchangeC = await exchangeMcpOAuthCode(db, {
      grant_type: "authorization_code",
      code: codeC,
      redirect_uri: "http://127.0.0.1:44444/cb",
      resource: TEST_RESOURCE,
      client_id: clientId,
      code_verifier: verifier,
    });
    expect(pgExchangeC.status).toBe(200);
    const accessC = pgExchangeC.body.access_token as string;
    const refreshC = pgExchangeC.body.refresh_token as string;
    const accessCHash = hashOpaqueSecret(accessC);

    const baseC = createInMemoryCloudAuthStateTransport();
    let signalBeforeAccessCImport!: () => void;
    const beforeAccessCImport = new Promise<void>((resolve) => {
      signalBeforeAccessCImport = resolve;
    });
    let releaseAccessCImport!: () => void;
    const accessCImportGate = new Promise<void>((resolve) => {
      releaseAccessCImport = resolve;
    });
    const transportC: CloudAuthStateTransport = {
      ...baseC,
      async putMcpAccessTokenIfAbsent(token, ttl) {
        if (token.tokenHash === accessCHash) {
          signalBeforeAccessCImport();
          await accessCImportGate;
        }
        return baseC.putMcpAccessTokenIfAbsent(token, ttl);
      },
    };
    setCloudAuthStateTransportForTests(transportC);

    const backfillCPromise = backfillCloudAuthStateFromDb(db);
    await beforeAccessCImport;

    // Before revoking refreshC, the unimported pre-seed PG grant must report "connected" (SEC-12, RUN-23).
    const orderCOwnerApp = new Hono();
    orderCOwnerApp.route("/", createOwnerLearningRoutes(db));
    const orderCJwt = await createSessionToken(userId);
    const checkOrderCState = async () => {
      const res = await orderCOwnerApp.request(`${TEST_ORIGIN}/api/agent-learning/eligible-inputs`, {
        headers: { Authorization: `Bearer ${orderCJwt}` },
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { mcp: { connectionState: string } }).mcp.connectionState;
    };
    expect(await checkOrderCState()).toBe("connected");

    // Refresh token + family are already in DynamoDB; accessC is NOT imported yet!
    // Revoking refreshC updates DynamoDB ONLY (because refreshC is found in DynamoDB).
    const revokeC = await revokeMcpOAuthToken(makeUnreachableDb(), {
      token: refreshC,
      client_id: clientId,
    });
    expect(revokeC.status).toBe(200);

    // Pre-seed PG introspection AND owner-learning connectionState of unimported accessC MUST
    // both honor live DynamoDB family revocation even before markSeeded completes (RUN-13, SEC-12, RUN-23)!
    const introspectC = await introspectMcpAccessToken(db, accessC);
    expect(introspectC.active).toBe(false);
    expect(await checkOrderCState()).toBe("not_connected");

    releaseAccessCImport();
    await backfillCPromise;
    expect((await introspectMcpAccessToken(makeUnreachableDb(), accessC)).active).toBe(false);
    expect(await checkOrderCState()).toBe("not_connected");
  });

  test("revoking an older access token preserves newer same-family grants (RUN-16), reconciliation preserves live revocations (RUN-17), and unconfigured reconciliation fails closed then recovers via reconcile (WEB-10)", async () => {
    const db = await setupTestDB();
    await seedRBAC(db);
    const userId = randomUUID();
    await db.insert(schema.users).values({
      id: userId,
      displayName: "Grant Lifecycle User",
      handle: "grantlifecycle",
    });
    await recordCurrentLegalAcceptance(db, userId, "account_creation", TEST_DEPLOY_SHA);

    // Issue an initial PG-only MCP grant before seeding so PG has an active access-token row for RUN-17.
    setCloudAuthStateTransportForTests(null);
    const reg = await registerMcpOAuthClient(db, {
      client_name: "Lifecycle Client",
      redirect_uris: ["http://127.0.0.1:45555/cb"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "agents:read games:read",
    });
    const clientId = reg.body.client_id as string;
    const verifier = "lifecycle-verifier-at-least-43-characters-long-1234567890";
    const approved = await authorizeMcpOAuth(db, { id: userId, walletAddress: null, displayName: "Grant Lifecycle User" }, {
      response_type: "code",
      client_id: clientId,
      redirect_uri: "http://127.0.0.1:45555/cb",
      resource: TEST_RESOURCE,
      scope: "agents:read games:read",
      selected_scope: "agents:read games:read",
      decision: "approve",
      state: "st-lifecycle",
      code_challenge: pkceChallenge(verifier),
      code_challenge_method: "S256",
    });
    const code = new URL(approved.body.redirectTo as string).searchParams.get("code")!;
    const initialTokens = await exchangeMcpOAuthCode(db, {
      grant_type: "authorization_code",
      code,
      redirect_uri: "http://127.0.0.1:45555/cb",
      resource: TEST_RESOURCE,
      client_id: clientId,
      code_verifier: verifier,
    });
    expect(initialTokens.status).toBe(200);
    const accessToken1 = initialTokens.body.access_token as string;
    const refreshToken1 = initialTokens.body.refresh_token as string;

    const base = createInMemoryCloudAuthStateTransport();
    let failSnapshotPut = false;
    const transport: CloudAuthStateTransport = {
      ...base,
      async putUserSnapshot(snapshot, options) {
        if (failSnapshotPut) throw new DynamoAuthUnavailableError("Simulated snapshot write outage");
        return base.putUserSnapshot(snapshot, options);
      },
    };
    setCloudAuthStateTransportForTests(transport);
    await backfillCloudAuthStateFromDb(db);

    const app = new Hono();
    app.route("/", createMcpOAuthRoutes(db, () => undefined));
    app.route("/", createMcpRoutes(makeUnreachableDb(), { auditLogger: () => undefined }));
    app.route("/", createOwnerLearningRoutes(db));
    app.route("/", createProfileRoutes(db, {
      moderatePublicIdentity: async () => ({ status: "allowed" }),
    }));
    const userJwt = await createSessionToken(userId);

    const checkConnectionState = async () => {
      const res = await app.request(`${TEST_ORIGIN}/api/agent-learning/eligible-inputs`, {
        headers: { Authorization: `Bearer ${userJwt}` },
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { mcp: { connectionState: string } }).mcp.connectionState;
    };
    expect(await checkConnectionState()).toBe("connected");

    // RUN-16: Rotate refreshToken1 -> issues accessToken2 in the SAME family.
    const rotated = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: refreshToken1,
        client_id: clientId,
      }),
    });
    expect(rotated.status).toBe(200);
    const rotatedBody = (await rotated.json()) as { access_token: string; refresh_token: string };
    const accessToken2 = rotatedBody.access_token;

    // Revoke ONLY the older accessToken1 -> accessToken2 MUST still work AND owner-learning MUST stay "connected"!
    const revoke1 = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: accessToken1, client_id: clientId }),
    });
    expect(revoke1.status).toBe(200);
    expect(await checkConnectionState()).toBe("connected");

    const ping2 = await app.request(`${TEST_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${accessToken2}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(ping2.status).toBe(200);

    // Revoke accessToken2 as well -> now owner-learning transitions to "not_connected"!
    const revoke2 = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: accessToken2, client_id: clientId }),
    });
    expect(revoke2.status).toBe(200);
    expect(await checkConnectionState()).toBe("not_connected");

    // RUN-17: Rerunning backfill --reconcile MUST NOT resurrect the revoked grant from the stale
    // unrevoked PostgreSQL accessToken1 row!
    await backfillCloudAuthStateFromDb(db, { reconcile: true });
    expect(await checkConnectionState()).toBe("not_connected");

    // WEB-10: When HOUSE_ASYNC_JOBS_QUEUE_URL is unset and DynamoDB write fails, PATCH /api/profile
    // still fails closed with 503 AUTH_STATE_UNAVAILABLE, and --reconcile converges once recovered.
    delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    failSnapshotPut = true;
    const failedPatch = await app.request(`${TEST_ORIGIN}/api/profile`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${userJwt}`,
      },
      body: JSON.stringify({ displayName: "Recovered Name", handle: "recoveredname" }),
    });
    expect(failedPatch.status).toBe(503);
    expect(await failedPatch.json()).toMatchObject({
      code: "AUTH_STATE_UNAVAILABLE",
      retryable: true,
    });

    failSnapshotPut = false;
    await backfillCloudAuthStateFromDb(db, { reconcile: true });
    const recoveredSnap = await base.getUserSnapshot(userId);
    expect(recoveredSnap?.displayName).toBe("Recovered Name");
    expect(recoveredSnap?.handle).toBe("recoveredname");
  });

  test("seed-boundary lookup retries across markSeeded (RUN-18), monotonic family TTL extends near-expiry imports (RUN-19), and pre-seed projection/write failures never burn credentials (SEC-9, RUN-20)", async () => {
    const db = await setupTestDB();
    await seedRBAC(db);
    const userId = randomUUID();
    await db.insert(schema.users).values({
      id: userId,
      displayName: "Boundary User",
      handle: "boundaryuser",
    });
    await recordCurrentLegalAcceptance(db, userId, "account_creation", TEST_DEPLOY_SHA);

    // Prepare PG-only MCP + web refresh tokens while DynamoDB is inactive.
    setCloudAuthStateTransportForTests(null);
    const reg = await registerMcpOAuthClient(db, {
      client_name: "Boundary Client",
      redirect_uris: ["http://127.0.0.1:46666/cb"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "agents:read games:read",
    });
    const clientId = reg.body.client_id as string;
    const verifier = "boundary-verifier-at-least-43-characters-long-1234567890";
    const issuePgTokens = async (state: string) => {
      const auth = await authorizeMcpOAuth(db, { id: userId, walletAddress: null, displayName: "Boundary User" }, {
        response_type: "code",
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:46666/cb",
        resource: TEST_RESOURCE,
        scope: "agents:read games:read",
        selected_scope: "agents:read games:read",
        decision: "approve",
        state,
        code_challenge: pkceChallenge(verifier),
        code_challenge_method: "S256",
      });
      const code = new URL(auth.body.redirectTo as string).searchParams.get("code")!;
      const tok = await exchangeMcpOAuthCode(db, {
        grant_type: "authorization_code",
        code,
        redirect_uri: "http://127.0.0.1:46666/cb",
        resource: TEST_RESOURCE,
        client_id: clientId,
        code_verifier: verifier,
      });
      return {
        accessToken: tok.body.access_token as string,
        refreshToken: tok.body.refresh_token as string,
      };
    };

    const mcp1 = await issuePgTokens("run18-mcp");
    const web1 = await issueWebSessionRefreshToken(db, userId);

    // 1. RUN-18: Revocation & web rotation miss immediately before markSeeded -> backfill imports
    //    items and marks seeded -> lookupAcrossSeedBoundary repeats cloud lookup ONCE and succeeds
    //    with ZERO PostgreSQL calls!
    const base18 = createInMemoryCloudAuthStateTransport();
    let signalRevokeAfterMiss!: () => void;
    const revokeAfterMiss = new Promise<void>((resolve) => {
      signalRevokeAfterMiss = resolve;
    });
    let releaseRevoke!: () => void;
    const revokeGate = new Promise<void>((resolve) => {
      releaseRevoke = resolve;
    });
    let pausedRevokeMiss = false;

    let signalWebAfterMiss!: () => void;
    const webAfterMiss = new Promise<void>((resolve) => {
      signalWebAfterMiss = resolve;
    });
    let releaseWeb!: () => void;
    const webGate = new Promise<void>((resolve) => {
      releaseWeb = resolve;
    });
    let pausedWebMiss = false;

    const transport18: CloudAuthStateTransport = {
      ...base18,
      async getMcpAccessTokenBundle(params) {
        const res = await base18.getMcpAccessTokenBundle(params);
        if (!pausedRevokeMiss && !res.token) {
          pausedRevokeMiss = true;
          signalRevokeAfterMiss();
          await revokeGate;
        }
        return res;
      },
      async getWebRefreshTokenBundle(tokenHash) {
        const res = await base18.getWebRefreshTokenBundle(tokenHash);
        if (!pausedWebMiss && !res.token) {
          pausedWebMiss = true;
          signalWebAfterMiss();
          await webGate;
        }
        return res;
      },
    };
    setCloudAuthStateTransportForTests(transport18);

    // Pass makeUnreachableDb() to PROVE neither operation touches PostgreSQL once markSeeded flips!
    const revoke18Promise = revokeMcpOAuthToken(makeUnreachableDb(), {
      token: mcp1.refreshToken,
      client_id: clientId,
    });
    const web18Promise = rotateWebSessionRefreshToken(makeUnreachableDb(), web1.refreshToken);

    await Promise.all([revokeAfterMiss, webAfterMiss]);

    // Backfill imports mcp1 & web1 and calls markSeeded() while both operations are sitting
    // right between their initial cloud miss and their second isSeeded() check!
    await backfillCloudAuthStateFromDb(db);
    expect(await base18.isSeeded()).toBe(true);

    releaseRevoke();
    releaseWeb();
    const [revoke18Res, web18Res] = await Promise.all([revoke18Promise, web18Promise]);
    expect(revoke18Res.status).toBe(200);
    expect(web18Res.status).toBe("ok");
    if (web18Res.status !== "ok" || !web18Res.refreshToken) {
      throw new Error("Expected web rotation across seed boundary to succeed");
    }
    // Verify mcp1 really was revoked in DynamoDB (not silently dropped as a 200 no-op!)
    expect((await introspectMcpAccessToken(makeUnreachableDb(), mcp1.accessToken)).active).toBe(false);
    expect(
      (await exchangeMcpOAuthCode(makeUnreachableDb(), {
        grant_type: "refresh_token",
        refresh_token: mcp1.refreshToken,
        client_id: clientId,
      })).status,
    ).toBe(400);

    // 2. RUN-19: Pre-seed rotation against an already-imported near-expiry family extends family TTL!
    setCloudAuthStateTransportForTests(null);
    let clockMs = Date.now();
    const nearExpiryWeb = await issueWebSessionRefreshToken(db, userId, {
      authenticatedAt: new Date(clockMs),
      now: new Date(clockMs),
    });
    const nearFamilyId = nearExpiryWeb.tokenFamilyId;

    const clockTransport = createInMemoryCloudAuthStateTransport({ nowMs: () => clockMs });
    // Pre-populate the family with a short TTL (+10s) as if an older sibling was imported first.
    await clockTransport.putFamilyMonotonic(
      "web",
      { familyId: nearFamilyId, userId, revokedAt: null, createdAtMs: clockMs - 60_000 },
      Math.floor(clockMs / 1000) + 10,
    );
    setCloudAuthStateTransportForTests(clockTransport);

    const rotatedNear = await rotateWebSessionRefreshToken(db, nearExpiryWeb.refreshToken, {
      nowFn: () => clockMs,
    });
    expect(rotatedNear.status).toBe("ok");
    if (rotatedNear.status !== "ok" || !rotatedNear.refreshToken) {
      throw new Error("Expected near-expiry family rotation to succeed");
    }
    // Advance clock +30s (well past the old +10s family TTL): the replacement token MUST still work!
    clockMs += 30_000;
    const afterOldFamilyTtl = await rotateWebSessionRefreshToken(makeUnreachableDb(), rotatedNear.refreshToken, {
      nowFn: () => clockMs,
    });
    expect(afterOldFamilyTtl.status).toBe("ok");

    // Also verify SigV4 putFamilyMonotonic emits conditional TTL extension (#ttl < :ttl).
    const sigv4Calls: Array<{ target: string; body: Record<string, unknown> }> = [];
    const sigv4Fam = createAwsSigV4AuthStateTransport(
      { tableName: "HouseAuthState-test", region: "us-west-1" },
      {
        resolveCredentials: TEST_AWS_CREDENTIALS,
        fetchFn: (async (_input: unknown, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          const target = headers.get("x-amz-target") ?? "";
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          sigv4Calls.push({ target, body });
          if (target.endsWith(".PutItem")) {
            return new Response(
              JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }),
              { status: 400 },
            );
          }
          return new Response(
            JSON.stringify({
              Attributes: {
                pk: { S: "web:fam:fam-sigv4" },
                payload: { S: JSON.stringify({ familyId: "fam-sigv4", userId, revokedAt: null, createdAtMs: clockMs }) },
                ttl: { N: String(Math.floor(clockMs / 1000) + 9999) },
              },
            }),
            { status: 200 },
          );
        }) as unknown as typeof fetch,
      },
    );
    const sigv4FamRes = await sigv4Fam.putFamilyMonotonic(
      "web",
      { familyId: "fam-sigv4", userId, revokedAt: null, createdAtMs: clockMs },
      Math.floor(clockMs / 1000) + 9999,
    );
    expect(sigv4FamRes.revokedAt).toBeNull();
    expect(sigv4Calls[1]?.target).toContain("UpdateItem");
    expect(sigv4Calls[1]?.body.UpdateExpression).toBe("SET #ttl = :ttl");
    expect(sigv4Calls[1]?.body.ConditionExpression).toBe(
      "attribute_exists(pk) AND (attribute_not_exists(#ttl) OR #ttl < :ttl)",
    );

    // 3. SEC-9 & RUN-20: Pre-seed projection / transient failures NEVER prematurely consume
    //    web refresh tokens, MCP refresh tokens, or MCP auth codes — retrying succeeds cleanly!
    setCloudAuthStateTransportForTests(null);
    const rollbackWeb = await issueWebSessionRefreshToken(db, userId);
    const rollbackMcp = await issuePgTokens("run20-mcp");
    const rollbackAuth = await authorizeMcpOAuth(db, { id: userId, walletAddress: null, displayName: "Boundary User" }, {
      response_type: "code",
      client_id: clientId,
      redirect_uri: "http://127.0.0.1:46666/cb",
      resource: TEST_RESOURCE,
      scope: "agents:read games:read",
      selected_scope: "agents:read games:read",
      decision: "approve",
      state: "run20-code",
      code_challenge: pkceChallenge(verifier),
      code_challenge_method: "S256",
    });
    const rollbackCode = new URL(rollbackAuth.body.redirectTo as string).searchParams.get("code")!;

    const base20 = createInMemoryCloudAuthStateTransport();
    let failNextMcpRotate = false;
    let failNextCodeConsume = false;
    const flaky20: CloudAuthStateTransport = {
      ...base20,
      async rotateMcpRefreshToken(params) {
        if (failNextMcpRotate) {
          failNextMcpRotate = false;
          throw new DynamoAuthUnavailableError("Simulated transient MCP rotation failure");
        }
        return base20.rotateMcpRefreshToken(params);
      },
      async consumeMcpAuthorizationCodeAndIssueTokens(params) {
        if (failNextCodeConsume) {
          failNextCodeConsume = false;
          throw new DynamoAuthUnavailableError("Simulated transient MCP code exchange failure");
        }
        return base20.consumeMcpAuthorizationCodeAndIssueTokens(params);
      },
    };
    setCloudAuthStateTransportForTests(flaky20);

    // (a) Web refresh projection error -> retry succeeds AND returns a usable replacement cookie!
    await expect(
      rotateWebSessionRefreshToken(db, rollbackWeb.refreshToken, {
        projectCloudSession: async () => {
          throw new Error("Simulated cloud session projection failure");
        },
      }),
    ).rejects.toThrow("Simulated cloud session projection failure");
    const webRetry = await rotateWebSessionRefreshToken(db, rollbackWeb.refreshToken);
    expect(webRetry.status).toBe("ok");
    if (webRetry.status !== "ok" || !webRetry.refreshToken) {
      throw new Error("Expected web retry after projection failure to return a replacement token");
    }
    expect((await rotateWebSessionRefreshToken(db, webRetry.refreshToken)).status).toBe("ok");

    // (b) MCP refresh transient failure before commit -> retry succeeds 200!
    failNextMcpRotate = true;
    await expect(
      exchangeMcpOAuthCode(db, {
        grant_type: "refresh_token",
        refresh_token: rollbackMcp.refreshToken,
        client_id: clientId,
      }),
    ).rejects.toBeInstanceOf(DynamoAuthUnavailableError);
    const mcpRetry = await exchangeMcpOAuthCode(db, {
      grant_type: "refresh_token",
      refresh_token: rollbackMcp.refreshToken,
      client_id: clientId,
    });
    expect(mcpRetry.status).toBe(200);

    // (c) MCP auth code transient failure before commit -> retry succeeds 200!
    failNextCodeConsume = true;
    await expect(
      exchangeMcpOAuthCode(db, {
        grant_type: "authorization_code",
        code: rollbackCode,
        redirect_uri: "http://127.0.0.1:46666/cb",
        resource: TEST_RESOURCE,
        client_id: clientId,
        code_verifier: verifier,
      }),
    ).rejects.toBeInstanceOf(DynamoAuthUnavailableError);
    const codeRetry = await exchangeMcpOAuthCode(db, {
      grant_type: "authorization_code",
      code: rollbackCode,
      redirect_uri: "http://127.0.0.1:46666/cb",
      resource: TEST_RESOURCE,
      client_id: clientId,
      code_verifier: verifier,
    });
    expect(codeRetry.status).toBe(200);
  });

  test("revocation between verification and marker write never resurrects grants during backfill (SEC-10, RUN-17) or live rotation (RUN-21), and durable outbox rejects memory-only fallback (WEB-12, WEB-13)", async () => {
    const db = await setupTestDB();
    await seedRBAC(db);
    const userId = randomUUID();
    await db.insert(schema.users).values({
      id: userId,
      displayName: "Race Guard User",
      handle: "raceguarduser",
    });
    await recordCurrentLegalAcceptance(db, userId, "account_creation", TEST_DEPLOY_SHA);

    // Issue PG-only MCP grant before backfill.
    setCloudAuthStateTransportForTests(null);
    const reg = await registerMcpOAuthClient(db, {
      client_name: "Race Guard Client",
      redirect_uris: ["http://127.0.0.1:47777/cb"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "agents:read games:read",
    });
    const clientId = reg.body.client_id as string;
    const verifier = "race-guard-verifier-at-least-43-characters-long-12345678";
    const issueGrant = async (state: string) => {
      const auth = await authorizeMcpOAuth(db, { id: userId, walletAddress: null, displayName: "Race Guard User" }, {
        response_type: "code",
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:47777/cb",
        resource: TEST_RESOURCE,
        scope: "agents:read games:read",
        selected_scope: "agents:read games:read",
        decision: "approve",
        state,
        code_challenge: pkceChallenge(verifier),
        code_challenge_method: "S256",
      });
      const code = new URL(auth.body.redirectTo as string).searchParams.get("code")!;
      const tok = await exchangeMcpOAuthCode(db, {
        grant_type: "authorization_code",
        code,
        redirect_uri: "http://127.0.0.1:47777/cb",
        resource: TEST_RESOURCE,
        client_id: clientId,
        code_verifier: verifier,
      });
      return {
        accessToken: tok.body.access_token as string,
        refreshToken: tok.body.refresh_token as string,
      };
    };

    const pgGrant = await issueGrant("sec10-backfill");

    // 1. SEC-10 & RUN-17: Backfill verifies grant against absent marker (expectedVersion === null)
    //    and pauses BEFORE setOwnerLearningActiveMcp. Concurrent revoke revokes token + writes
    //    empty versioned tombstone -> backfill MUST fail CAS, re-verify live bundle, and NOT
    //    resurrect the revoked grant!
    const base = createInMemoryCloudAuthStateTransport();
    let signalBackfillBeforeMarkerWrite!: () => void;
    const backfillBeforeMarkerWrite = new Promise<void>((resolve) => {
      signalBackfillBeforeMarkerWrite = resolve;
    });
    let releaseBackfillMarkerWrite!: () => void;
    const backfillMarkerGate = new Promise<void>((resolve) => {
      releaseBackfillMarkerWrite = resolve;
    });
    let pauseBackfillNonEmptyWrite = true;

    let pauseLiveNonEmptyWrite = false;
    let signalLiveBeforeMarkerWrite!: () => void;
    let liveBeforeMarkerWrite = new Promise<void>((resolve) => {
      signalLiveBeforeMarkerWrite = resolve;
    });
    let releaseLiveMarkerWrite!: () => void;
    let liveMarkerGate = new Promise<void>((resolve) => {
      releaseLiveMarkerWrite = resolve;
    });
    let failAllMarkerWrites = false;

    const raceTransport: CloudAuthStateTransport = {
      ...base,
      async setOwnerLearningActiveMcp(marker, ttl, putOptions) {
        if (failAllMarkerWrites) {
          throw new DynamoAuthUnavailableError("Simulated marker outage");
        }
        if (pauseBackfillNonEmptyWrite && Object.keys(marker.grants).length > 0) {
          pauseBackfillNonEmptyWrite = false;
          signalBackfillBeforeMarkerWrite();
          await backfillMarkerGate;
        } else if (pauseLiveNonEmptyWrite && Object.keys(marker.grants).length > 0) {
          pauseLiveNonEmptyWrite = false;
          signalLiveBeforeMarkerWrite();
          await liveMarkerGate;
        }
        return base.setOwnerLearningActiveMcp(marker, ttl, putOptions);
      },
    };
    setCloudAuthStateTransportForTests(raceTransport);

    const backfillPromise = backfillCloudAuthStateFromDb(db);
    await backfillBeforeMarkerWrite;

    // Revoke pgGrant while backfill is paused right between bundle verification and marker write!
    await revokeMcpOAuthToken(db, { token: pgGrant.accessToken, client_id: clientId });
    releaseBackfillMarkerWrite();
    await backfillPromise;

    const app = new Hono();
    app.route("/", createOwnerLearningRoutes(db));
    app.route("/", createProfileRoutes(db, {
      moderatePublicIdentity: async () => ({ status: "allowed" }),
    }));
    const userJwt = await createSessionToken(userId);
    const checkConnectionState = async () => {
      const res = await app.request(`${TEST_ORIGIN}/api/agent-learning/eligible-inputs`, {
        headers: { Authorization: `Bearer ${userJwt}` },
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { mcp: { connectionState: string } }).mcp.connectionState;
    };
    expect(await checkConnectionState()).toBe("not_connected");

    // 2. RUN-21 (a): Live rotation family revocation between rotateMcpRefreshToken and
    //    recordOwnerLearningActiveMcpGrantInCloud never recreates the revoked grant!
    const liveGrant = await issueGrant("run21-live");
    expect(await checkConnectionState()).toBe("connected");

    liveBeforeMarkerWrite = new Promise<void>((resolve) => {
      signalLiveBeforeMarkerWrite = resolve;
    });
    liveMarkerGate = new Promise<void>((resolve) => {
      releaseLiveMarkerWrite = resolve;
    });
    pauseLiveNonEmptyWrite = true;

    const rotatePromise = exchangeMcpOAuthCode(db, {
      grant_type: "refresh_token",
      refresh_token: liveGrant.refreshToken,
      client_id: clientId,
    });
    await liveBeforeMarkerWrite;

    // Revoke the refresh family while rotation is paused before recording the new grant!
    await revokeMcpOAuthToken(db, { token: liveGrant.refreshToken, client_id: clientId });
    releaseLiveMarkerWrite();
    const rotateRes = await rotatePromise;
    expect(rotateRes.status).toBe(200);
    expect(await checkConnectionState()).toBe("not_connected");

    // 3. RUN-21 (b): Exhausted live marker retries enqueue durable auth_state_owner_learning_sync
    //    reconciliation job, which heals owner-learning state with 0 DB calls!
    const sqsEnqueued: Array<{ queueUrl: string; body: string }> = [];
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = TEST_QUEUE_URL;
    setCloudJobTransportForTests({
      async send(input) {
        sqsEnqueued.push({ queueUrl: input.queueUrl, body: input.body });
        return { messageId: `ol-msg-${sqsEnqueued.length}` };
      },
    });
    failAllMarkerWrites = true;
    await issueGrant("run21-reconcile");
    expect(await checkConnectionState()).toBe("not_connected");
    expect(sqsEnqueued.length).toBeGreaterThanOrEqual(1);
    const olEnvelope = parseAsyncJobEnvelope(sqsEnqueued[sqsEnqueued.length - 1]!.body);
    expect(olEnvelope).toMatchObject({
      kind: "auth_state_owner_learning_sync",
      targetId: userId,
    });

    failAllMarkerWrites = false;
    await executeAsyncJob(makeUnreachableDb(), olEnvelope!, { runtime: "lambda" });
    expect(await checkConnectionState()).toBe("connected");

    // 4. WEB-12: enqueueAsyncJobWithOutboxFallback uses requireDurable:true -> persists to S3
    //    outbox when SQS fails, and REJECTS when BOTH SQS and S3 fail (never silent memory-only
    //    "queued"!), while PATCH /api/profile still returns HTTP 503 AUTH_STATE_UNAVAILABLE!
    setCloudJobTransportForTests({
      async send() {
        throw new Error("Simulated SQS outage");
      },
    });
    const outboxEntries: PersistedCloudWakeup[] = [];
    setCloudWakeupOutboxStoreForTests({
      async put(entry) {
        outboxEntries.push(entry);
      },
      async list() {
        return outboxEntries;
      },
      async delete() {},
    });
    const s3FallbackRes = await enqueueAsyncJobWithOutboxFallback("auth_state_snapshot_sync", userId);
    expect(s3FallbackRes).toBe("queued");
    expect(outboxEntries.length).toBe(1);

    setCloudWakeupOutboxStoreForTests({
      async put() {
        throw new Error("Simulated S3 outbox outage");
      },
      async list() {
        return [];
      },
      async delete() {},
    });
    await expect(
      enqueueAsyncJobWithOutboxFallback("auth_state_snapshot_sync", userId),
    ).rejects.toThrow("both SQS and the recovery outbox");

    // Also verify rejecting both SQS and S3 outbox still yields HTTP 503 on PATCH /api/profile!
    const failingSnapTransport: CloudAuthStateTransport = {
      ...base,
      async putUserSnapshot() {
        throw new DynamoAuthUnavailableError("Simulated DynamoDB snapshot failure");
      },
    };
    setCloudAuthStateTransportForTests(failingSnapTransport);
    const profile503 = await app.request(`${TEST_ORIGIN}/api/profile`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${userJwt}`,
      },
      body: JSON.stringify({ displayName: "Still 503", handle: "still503" }),
    });
    expect(profile503.status).toBe(503);
    expect(await profile503.json()).toMatchObject({
      code: "AUTH_STATE_UNAVAILABLE",
      retryable: true,
    });

    // 5. WEB-13: Verify sentinel HOUSE_AUTH_STATE_TABLE in env is cleared by beforeEach isolation.
    expect(process.env.HOUSE_AUTH_STATE_TABLE).toBeUndefined();
  });

  test("delayed grant recording respects user ban/watermark across unban (SEC-11, RUN-22), and delayed ban snapshot reconciliation preserves post-unban grants (RUN-24)", async () => {
    const db = await setupTestDB();
    await seedRBAC(db);
    const adminId = randomUUID();
    const userId = randomUUID();
    await db.insert(schema.users).values([
      { id: adminId, displayName: "Admin Guard", handle: "adminguard" },
      { id: userId, displayName: "Unban Guard", handle: "unbanguard" },
    ]);
    const [sysopRole] = await db.select().from(schema.roles).where(eq(schema.roles.name, "sysop"));
    await db.insert(schema.userRoles).values({ userId: adminId, roleId: sysopRole!.id, grantedBy: "test" });
    await recordCurrentLegalAcceptance(db, userId, "account_creation", TEST_DEPLOY_SHA);

    const base = createInMemoryCloudAuthStateTransport();
    let failMarkerWrites = false;
    let failSnapshotPuts = false;
    const flaky: CloudAuthStateTransport = {
      ...base,
      async setOwnerLearningActiveMcp(marker, ttl, putOptions) {
        if (failMarkerWrites) throw new DynamoAuthUnavailableError("Simulated marker outage");
        return base.setOwnerLearningActiveMcp(marker, ttl, putOptions);
      },
      async putUserSnapshot(snapshot, putOptions) {
        if (failSnapshotPuts) throw new DynamoAuthUnavailableError("Simulated snapshot outage");
        return base.putUserSnapshot(snapshot, putOptions);
      },
    };
    setCloudAuthStateTransportForTests(flaky);
    await base.markSeeded(Date.now());
    await syncUserAuthSnapshotToCloud(db, userId);

    const enqueued: Array<{ queueUrl: string; body: string }> = [];
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = TEST_QUEUE_URL;
    setCloudJobTransportForTests({
      async send(input) {
        enqueued.push({ queueUrl: input.queueUrl, body: input.body });
        return { messageId: `msg-${enqueued.length}` };
      },
    });

    const reg = await registerMcpOAuthClient(db, {
      client_name: "Ban Reconciliation Client",
      redirect_uris: ["http://127.0.0.1:48888/cb"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "agents:read games:read",
    });
    const clientId = reg.body.client_id as string;
    const verifier = "ban-reconcile-verifier-at-least-43-characters-long-12345";
    const issueGrantAt = async (state: string, atDate: Date) => {
      const auth = await authorizeMcpOAuth(
        db,
        { id: userId, walletAddress: null, displayName: "Unban Guard" },
        {
          response_type: "code",
          client_id: clientId,
          redirect_uri: "http://127.0.0.1:48888/cb",
          resource: TEST_RESOURCE,
          scope: "agents:read games:read",
          selected_scope: "agents:read games:read",
          decision: "approve",
          state,
          code_challenge: pkceChallenge(verifier),
          code_challenge_method: "S256",
        },
        atDate,
      );
      const code = new URL(auth.body.redirectTo as string).searchParams.get("code")!;
      const tok = await exchangeMcpOAuthCode(
        db,
        {
          grant_type: "authorization_code",
          code,
          redirect_uri: "http://127.0.0.1:48888/cb",
          resource: TEST_RESOURCE,
          client_id: clientId,
          code_verifier: verifier,
        },
        atDate,
      );
      expect(tok.status).toBe(200);
      return {
        accessToken: tok.body.access_token as string,
        refreshToken: tok.body.refresh_token as string,
      };
    };

    const app = new Hono();
    app.route("/", createOwnerLearningRoutes(db));
    const checkState = async () => {
      const jwt = await createSessionToken(userId);
      const res = await app.request(`${TEST_ORIGIN}/api/agent-learning/eligible-inputs`, {
        headers: { Authorization: `Bearer ${jwt}` },
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { mcp: { connectionState: string } }).mcp.connectionState;
    };

    // 1. SEC-11 & RUN-22: Issue pre-ban grant at T1 while marker writes fail -> queues delayed
    //    auth_state_owner_learning_sync (action: "record").
    const t1Ms = Date.now() - 10_000;
    failMarkerWrites = true;
    const preBanGrant = await issueGrantAt("pre-ban-delayed-record", new Date(t1Ms));
    failMarkerWrites = false;
    const delayedRecordEnvelope = parseAsyncJobEnvelope(enqueued[enqueued.length - 1]!.body);
    expect(delayedRecordEnvelope).toMatchObject({
      kind: "auth_state_owner_learning_sync",
      targetId: userId,
    });

    // Ban user at T2 (> T1) -> raises revokedBeforeMs >= T2 and clears marker; then unban user!
    await db.transaction((tx) => banAccountInTransaction(tx, { userId, actorId: adminId, reason: "ban" }));
    const t2Ms = Date.now();
    await syncUserAuthSnapshotToCloud(db, userId, {
      revokedBeforeMs: t2Ms,
      clearOwnerLearningMcp: true,
      nowMs: t2Ms,
    });
    await db.transaction((tx) => unbanAccountInTransaction(tx, { userId, actorId: adminId }));
    await syncUserAuthSnapshotToCloud(db, userId);

    // Pre-ban token is rejected by MCP introspection against the retained revokedBeforeMs watermark.
    expect((await introspectMcpAccessToken(makeUnreachableDb(), preBanGrant.accessToken)).active).toBe(false);

    // Executing the delayed pre-ban record job MUST honor the user's revokedBeforeMs watermark
    // and keep owner-learning state at "not_connected"!
    await executeAsyncJob(makeUnreachableDb(), delayedRecordEnvelope!, { runtime: "lambda" });
    expect(await checkState()).toBe("not_connected");

    // 2. RUN-24: A failed ban sync queues auth_state_snapshot_sync with revokedBeforeMs +
    //    clearOwnerLearningMcp. User is unbanned and receives a FRESH post-unban grant before
    //    that delayed ban reconciliation job executes -> executing the delayed job MUST preserve
    //    the fresh post-unban grant!
    await db.transaction((tx) => banAccountInTransaction(tx, { userId, actorId: adminId, reason: "ban-2" }));
    const tBan2Ms = Date.now();
    failSnapshotPuts = true;
    await expect(
      syncUserAuthSnapshotToCloud(db, userId, {
        revokedBeforeMs: tBan2Ms,
        clearOwnerLearningMcp: true,
        nowMs: tBan2Ms,
      }),
    ).rejects.toBeInstanceOf(DynamoAuthUnavailableError);
    failSnapshotPuts = false;
    const delayedBanEnvelope = parseAsyncJobEnvelope(enqueued[enqueued.length - 1]!.body);
    expect(delayedBanEnvelope).toMatchObject({
      kind: "auth_state_snapshot_sync",
      targetId: userId,
      payload: { revokedBeforeMs: tBan2Ms, clearOwnerLearningMcp: true },
    });

    // Unban user and sync active snapshot (preserving revokedBeforeMs >= tBan2Ms), then issue
    // a brand-new post-unban grant strictly after tBan2Ms.
    await db.transaction((tx) => unbanAccountInTransaction(tx, { userId, actorId: adminId }));
    await syncUserAuthSnapshotToCloud(db, userId, { revokedBeforeMs: tBan2Ms });
    await new Promise((resolve) => setTimeout(resolve, 15));
    const postUnbanGrant = await issueGrantAt("post-unban-fresh", new Date());
    expect((await introspectMcpAccessToken(makeUnreachableDb(), postUnbanGrant.accessToken)).active).toBe(true);
    expect(await checkState()).toBe("connected");

    // Now execute the delayed ban reconciliation job from tBan2Ms -> MUST preserve postUnbanGrant!
    await executeAsyncJob(db, delayedBanEnvelope!, { runtime: "lambda" });
    expect((await introspectMcpAccessToken(makeUnreachableDb(), postUnbanGrant.accessToken)).active).toBe(true);
    expect(await checkState()).toBe("connected");

    // 3. SEC-13 & RUN-25: Overlapping in-flight ban clear paused AFTER publishing its inactive
    //    snapshot and BEFORE reading/writing the marker while an unban + fresh grant completes!
    //    When the ban's clear resumes, it re-reads the now-active user snapshot inside the CAS
    //    attempt, prunes the older grant (postUnbanGrant < tBan3Ms), and PRESERVES the fresh
    //    post-unban-3 grant!
    await new Promise((resolve) => setTimeout(resolve, 15));
    await db.transaction((tx) => banAccountInTransaction(tx, { userId, actorId: adminId, reason: "ban-3" }));
    const tBan3Ms = Date.now();

    let pauseNextClearRead = true;
    let signalBanPausedBeforeClear!: () => void;
    const banPausedBeforeClear = new Promise<void>((resolve) => {
      signalBanPausedBeforeClear = resolve;
    });
    let releaseBanClear!: () => void;
    const banClearGate = new Promise<void>((resolve) => {
      releaseBanClear = resolve;
    });
    const overlapTransport: CloudAuthStateTransport = {
      ...base,
      async getOwnerLearningActiveMcp(uid) {
        if (pauseNextClearRead && uid === userId) {
          pauseNextClearRead = false;
          signalBanPausedBeforeClear();
          await banClearGate;
        }
        return base.getOwnerLearningActiveMcp(uid);
      },
    };
    setCloudAuthStateTransportForTests(overlapTransport);

    // Ban publishes its inactive snapshot (bannedAt != null), then pauses right as its
    // clearAllOwnerLearningActiveMcpGrantsInCloud begins reading the marker!
    const inFlightBanSync = syncUserAuthSnapshotToCloud(db, userId, {
      revokedBeforeMs: tBan3Ms,
      clearOwnerLearningMcp: true,
      nowMs: tBan3Ms,
    });
    await banPausedBeforeClear;
    expect((await base.getUserSnapshot(userId))?.bannedAt).not.toBeNull();

    // While the ban writer is paused before clearing the marker, unban the account and issue
    // a brand-new post-unban grant strictly after tBan3Ms!
    await db.transaction((tx) => unbanAccountInTransaction(tx, { userId, actorId: adminId }));
    await syncUserAuthSnapshotToCloud(db, userId, { revokedBeforeMs: tBan3Ms });
    await new Promise((resolve) => setTimeout(resolve, 15));
    const postUnban3Grant = await issueGrantAt("post-unban-3-overlap", new Date());
    expect((await introspectMcpAccessToken(makeUnreachableDb(), postUnban3Grant.accessToken)).active).toBe(true);
    expect(await checkState()).toBe("connected");

    // Resume the original in-flight ban's clear -> MUST prune older pre-tBan3Ms grant while
    // PRESERVING postUnban3Grant!
    releaseBanClear();
    await inFlightBanSync;
    expect((await introspectMcpAccessToken(makeUnreachableDb(), postUnban3Grant.accessToken)).active).toBe(true);
    expect(await checkState()).toBe("connected");
    const finalMarker = await base.getOwnerLearningActiveMcp(userId);
    expect(Object.keys(finalMarker?.grants ?? {}).length).toBe(1);
    expect(Object.values(finalMarker?.grants ?? {})[0]?.createdAtMs).toBeGreaterThanOrEqual(tBan3Ms);
  });

  test("serves GET /api/admin/puzzler/access at 0 ACU from DynamoDB auth state for allowed, denied, unauthenticated, and revoked-role callers, with safe DB fallback on cold miss", async () => {
    const transport = createInMemoryCloudAuthStateTransport();
    setCloudAuthStateTransportForTests(transport);
    const nowMs = Date.now();
    const allowedUserId = randomUUID();
    const deniedUserId = randomUUID();

    await transport.putUserSnapshot(
      makeSnapshot(allowedUserId, nowMs, {
        roles: ["admin"],
        permissions: ["manage_competitions", "view_admin"],
        revision: 1,
      }),
    );
    await transport.putUserSnapshot(
      makeSnapshot(deniedUserId, nowMs, {
        roles: ["producer"],
        permissions: ["manage_game_assets"],
        revision: 1,
      }),
    );

    const allowedToken = await createSessionToken(allowedUserId);
    const deniedToken = await createSessionToken(deniedUserId);

    const { app, getEnsureReadyCalls } = buildZeroDbApp({ nowMs: () => nowMs });

    // 1. Unauthenticated caller -> 401 with 0 DB wakes.
    const unauthed = await app.request("http://localhost/api/admin/puzzler/access");
    expect(unauthed.status).toBe(401);
    expect(getEnsureReadyCalls()).toBe(0);

    // 2. Allowed caller -> 200 { allowed: true }, X-House-Db-State: bypassed, Cache-Control: private, no-store, 0 DB wakes.
    const allowedRes = await app.request("http://localhost/api/admin/puzzler/access", {
      headers: { Authorization: `Bearer ${allowedToken}` },
    });
    expect(allowedRes.status).toBe(200);
    expect(allowedRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(allowedRes.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await allowedRes.json()).toEqual({ allowed: true });
    expect(getEnsureReadyCalls()).toBe(0);

    // 3. Denied caller (lacks manage_competitions) -> 403, X-House-Db-State: bypassed, 0 DB wakes.
    const deniedRes = await app.request("http://localhost/api/admin/puzzler/access", {
      headers: { Authorization: `Bearer ${deniedToken}` },
    });
    expect(deniedRes.status).toBe(403);
    expect(deniedRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(getEnsureReadyCalls()).toBe(0);

    // 4. Live revocation of manage_competitions immediately returns 403 with 0 DB wakes.
    await transport.putUserSnapshot(
      makeSnapshot(allowedUserId, nowMs + 1000, {
        roles: ["viewer"],
        permissions: [],
        revision: 2,
      }),
    );
    const revokedRes = await app.request("http://localhost/api/admin/puzzler/access", {
      headers: { Authorization: `Bearer ${allowedToken}` },
    });
    expect(revokedRes.status).toBe(403);
    expect(revokedRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(getEnsureReadyCalls()).toBe(0);

    // 5. Cold pre-seed DynamoDB miss wakes DB lazily via ensureReady, seeds snapshot, and subsequent call is 0-DB!
    const pgDb = await setupTestDB();
    await seedRBAC(pgDb);
    const coldUserId = randomUUID();
    await pgDb.insert(schema.users).values({
      id: coldUserId,
      publicId: randomUUID(),
      displayName: "Cold Operator",
      createdAt: new Date(nowMs).toISOString(),
    });
    await recordCurrentLegalAcceptance(pgDb, coldUserId, "account_creation", TEST_DEPLOY_SHA);
    const [adminRole] = await pgDb
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.name, "admin"));
    await pgDb.insert(schema.userRoles).values({
      userId: coldUserId,
      roleId: adminRole!.id,
    });
    const coldToken = await createSessionToken(coldUserId);
    const pgApp = buildZeroDbApp({ db: pgDb, nowMs: () => nowMs });

    const coldMissRes = await pgApp.app.request("http://localhost/api/admin/puzzler/access", {
      headers: { Authorization: `Bearer ${coldToken}` },
    });
    expect(coldMissRes.status).toBe(200);
    expect(coldMissRes.headers.get(DATABASE_STATE_HEADER)).toBe("woken");
    expect(await coldMissRes.json()).toEqual({ allowed: true });
    expect(pgApp.getEnsureReadyCalls()).toBe(1);

    // Snapshot is now seeded in DynamoDB -> zero-DB app serves 200 with 0 DB queries!
    const afterSeedRes = await app.request("http://localhost/api/admin/puzzler/access", {
      headers: { Authorization: `Bearer ${coldToken}` },
    });
    expect(afterSeedRes.status).toBe(200);
    expect(afterSeedRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(getEnsureReadyCalls()).toBe(0);
  });

  test("preserves MCP_OAUTH_AUDIENCE and MCP_OAUTH_PURPOSE constants", () => {
    expect(MCP_OAUTH_AUDIENCE).toBe("game-mcp");
    expect(MCP_OAUTH_PURPOSE).toBe("mcp_access");
    expect(MCP_OAUTH_CLIENT_ID.length).toBeGreaterThan(0);
  });
});
