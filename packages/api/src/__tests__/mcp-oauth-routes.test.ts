import { testUserIdForWallet } from "./rbac-fixtures.js";
import type { editorLibrary, editorRecordings, editorPreview } from "../game-mcp/puzzler-editor";
import { createMcpRoutes } from "../routes/mcp";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { and, eq, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { createSessionToken } from "../middleware/auth.js";
import { createAuthRoutes } from "../routes/auth.js";
import {
  createMcpOAuthRoutes,
  type McpOAuthAuditEvent,
} from "../routes/mcp-oauth.js";
import {
  MCP_OAUTH_CLIENT_ID,
  buildOAuthRedirect,
  getMcpOAuthResourceUri,
  hashOpaqueSecret,
  pkceS256,
} from "../services/mcp-oauth.js";
import {
  CURRENT_PRIVACY_VERSION,
  CURRENT_TERMS_VERSION,
} from "../services/legal-acceptance.js";
import { setupTestDB } from "./test-utils.js";

const MCP_ADDRESS = "0xmcp000000000000000000000000000000000011";
const NON_MCP_ADDRESS = "0xnomcp000000000000000000000000000000001";
const MCP_OAUTH_DEFAULT_READ_SCOPE = "agents:read games:read";
const MCP_OAUTH_FULL_USER_SCOPE = "agents:read agents:write games:read";
const MCP_OAUTH_ALL_SCOPE = "agents:read agents:write games:read producer";
const MCP_OAUTH_SUPPORTED_SCOPE = "agents:read agents:write games:read games:resume producer producer:edit producer:render producer:routing moderation:read moderation:write assets:manage producer:media competitions:read competitions:edit competitions:run";
const MCP_OAUTH_SCOPE = "producer";
const REDIRECT_URI = "http://127.0.0.1:34789/oauth/callback";
const DYNAMIC_REDIRECT_URI = "http://127.0.0.1:49281/codex/callback";
const CLAUDE_REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
const CHATGPT_REDIRECT_URIS = [
  "https://chatgpt.com/connector/oauth/_syG1DzKsjXV",
  "https://chatgpt.com/connector/oauth/SvtDqU1r6I17",
  "https://chatgpt.com/connector_platform_oauth_redirect",
] as const;
const GROK_REDIRECT_URI = "https://grok.com/connectors-oauth-exchange-code/";
const ANTIGRAVITY_REDIRECT_URI = "https://antigravity.google/oauth-callback";
const GEMINI_REDIRECT_URI =
  "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-29176efe67341fa121da5419";
const GEMINI_REDIRECT_URIS = [
  "https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-29176efe67341fa121da5419",
  "https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-29176efe67341fa121da5419",
  GEMINI_REDIRECT_URI,
  "https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-29176efe67341fa121da5419",
  "https://oauth-redirect-test.googleusercontent.com/a/user_bound_custom-mcp-29176efe67341fa121da5419",
  "https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-29176efe67341fa121da5419",
] as const;
const GEMINI_OTHER_USER_REDIRECT_URI =
  "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-0123456789abcdef01234567";
const RESOURCE_URI = "http://127.0.0.1:3000/mcp";
const PRODUCER_RESOURCE_URI = RESOURCE_URI;
const DEPLOYED_RESOURCE_URI = "https://influence.example/mcp";
const INTROSPECTION_SECRET = "test-introspection-secret";

const previousWebBase = process.env.WEB_BASE_URL;
beforeAll(() => {
  process.env.JWT_SECRET = "test-jwt-secret-mcp-oauth";
  process.env.ADMIN_ADDRESS = "0xadmin000000000000000000000000000000000001";
  process.env.INFLUENCE_MCP_INTROSPECTION_SECRET = INTROSPECTION_SECRET;
  process.env.MCP_OAUTH_RESOURCE_URI = RESOURCE_URI;
  process.env.WEB_BASE_URL = "http://localhost:3001";
});
afterAll(() => restoreOptionalEnv("WEB_BASE_URL", previousWebBase));

describe("MCP OAuth routes", () => {
  let db: DrizzleDB;
  let app: Hono;
  let auditEvents: McpOAuthAuditEvent[];

  beforeEach(async () => {
    db = await setupTestDB();
    await seedRBAC(db);
    auditEvents = [];
    app = new Hono();
    app.route("/", createMcpOAuthRoutes(db, (event) => auditEvents.push(event)));
    app.route("/", createAuthRoutes(db));
    process.env.INFLUENCE_MCP_INTROSPECTION_SECRET = INTROSPECTION_SECRET;
  });

  test("publishes MCP OAuth resource and authorization-server metadata", async () => {
    const protectedResource = await app.request("/.well-known/oauth-protected-resource");
    expect(protectedResource.status).toBe(200);
    expect(await jsonObject(protectedResource)).toMatchObject({
      resource: RESOURCE_URI,
      authorization_servers: ["http://127.0.0.1:3000"],
      scopes_supported: ["agents:read", "agents:write", "games:read", "games:resume", "producer", "producer:edit", "producer:render", "producer:routing", "moderation:read", "moderation:write", "assets:manage", "producer:media", "competitions:read", "competitions:edit", "competitions:run"],
      bearer_methods_supported: ["header"],
      resource_name: "The House",
    });

    const protectedResourceForPath = await app.request("/.well-known/oauth-protected-resource/mcp");
    expect(protectedResourceForPath.status).toBe(200);
    expect(await jsonObject(protectedResourceForPath)).toMatchObject({
      resource: RESOURCE_URI,
      scopes_supported: ["agents:read", "agents:write", "games:read", "games:resume", "producer", "producer:edit", "producer:render", "producer:routing", "moderation:read", "moderation:write", "assets:manage", "producer:media", "competitions:read", "competitions:edit", "competitions:run"],
    });

    const producerProtectedResource = await app.request(
      "/.well-known/oauth-protected-resource/mcp/producer",
    );
    expect(producerProtectedResource.status).toBe(404);

    const authorizationServer = await app.request("/.well-known/oauth-authorization-server");
    expect(authorizationServer.status).toBe(200);
    expect(await jsonObject(authorizationServer)).toMatchObject({
      issuer: "http://127.0.0.1:3000",
      authorization_response_iss_parameter_supported: true,
      authorization_endpoint: "http://localhost:3001/oauth/mcp/authorize",
      token_endpoint: "http://127.0.0.1:3000/api/oauth/mcp/token",
      revocation_endpoint: "http://127.0.0.1:3000/api/oauth/mcp/revoke",
      registration_endpoint: "http://127.0.0.1:3000/api/oauth/mcp/register",
      scopes_supported: ["agents:read", "agents:write", "games:read", "games:resume", "producer", "producer:edit", "producer:render", "producer:routing", "moderation:read", "moderation:write", "assets:manage", "producer:media", "competitions:read", "competitions:edit", "competitions:run"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id: MCP_OAUTH_CLIENT_ID,
    });
  });

  test("binds callbacks to the configured issuer instead of redirect or response parameters", () => {
    const redirect = new URL(buildOAuthRedirect(`${REDIRECT_URI}?iss=https://wrong.example`, {
      error: "access_denied",
      state: "denied-state",
      iss: "https://also-wrong.example",
    }));
    expect(redirect.searchParams.getAll("iss")).toEqual([new URL(RESOURCE_URI).origin]);
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("state")).toBe("denied-state");
  });

  test("derives public API OAuth metadata from the games resource origin", async () => {
    const previousResource = process.env.MCP_OAUTH_RESOURCE_URI;
    const previousWebBase = process.env.WEB_BASE_URL;

    process.env.MCP_OAUTH_RESOURCE_URI = DEPLOYED_RESOURCE_URI;
    process.env.WEB_BASE_URL = "https://influence.example";

    try {
      const authorizationServer = await app.request(
        "http://internal-caddy/.well-known/oauth-authorization-server",
      );
      expect(authorizationServer.status).toBe(200);
      expect(await jsonObject(authorizationServer)).toMatchObject({
        issuer: "https://influence.example",
        authorization_endpoint: "https://influence.example/oauth/mcp/authorize",
        token_endpoint: "https://influence.example/api/oauth/mcp/token",
        revocation_endpoint: "https://influence.example/api/oauth/mcp/revoke",
        registration_endpoint: "https://influence.example/api/oauth/mcp/register",
      });

      const protectedResource = await app.request(
        "http://internal-caddy/.well-known/oauth-protected-resource/mcp",
      );
      expect(protectedResource.status).toBe(200);
      expect(await jsonObject(protectedResource)).toMatchObject({
        resource: DEPLOYED_RESOURCE_URI,
        authorization_servers: ["https://influence.example"],
      });
    } finally {
      process.env.MCP_OAUTH_RESOURCE_URI = previousResource;
      process.env.WEB_BASE_URL = previousWebBase;
    }
  });

  test("fails fast instead of publishing local OAuth resource metadata in production", async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousResource = process.env.MCP_OAUTH_RESOURCE_URI;
    const previousLegacyGamesResource = process.env.MCP_OAUTH_GAMES_RESOURCE_URI;
    const previousWebBase = process.env.WEB_BASE_URL;

    process.env.NODE_ENV = "production";
    delete process.env.MCP_OAUTH_RESOURCE_URI;
    delete process.env.MCP_OAUTH_GAMES_RESOURCE_URI;
    process.env.WEB_BASE_URL = "https://influence-staging.example";

    try {
      const protectedResource = await app.request(
        "http://internal-caddy/.well-known/oauth-protected-resource/mcp",
      );
      expect(protectedResource.status).toBe(503);
      expect(await jsonObject(protectedResource)).toMatchObject({
        error: "server_error",
        error_description: "MCP_OAUTH_RESOURCE_URI is not configured",
      });

      const authorizationServer = await app.request(
        "http://internal-caddy/.well-known/oauth-authorization-server",
      );
      expect(authorizationServer.status).toBe(503);
      expect(await jsonObject(authorizationServer)).toMatchObject({
        error: "server_error",
        error_description: "MCP_OAUTH_RESOURCE_URI is not configured",
      });
    } finally {
      restoreOptionalEnv("NODE_ENV", previousNodeEnv);
      restoreOptionalEnv("MCP_OAUTH_RESOURCE_URI", previousResource);
      restoreOptionalEnv("MCP_OAUTH_GAMES_RESOURCE_URI", previousLegacyGamesResource);
      restoreOptionalEnv("WEB_BASE_URL", previousWebBase);
    }
  });

  test("accepts the legacy games resource URI as a migration input", async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousResource = process.env.MCP_OAUTH_RESOURCE_URI;
    const previousLegacyGamesResource = process.env.MCP_OAUTH_GAMES_RESOURCE_URI;
    const previousWebBase = process.env.WEB_BASE_URL;

    process.env.NODE_ENV = "production";
    delete process.env.MCP_OAUTH_RESOURCE_URI;
    process.env.MCP_OAUTH_GAMES_RESOURCE_URI = DEPLOYED_RESOURCE_URI;
    process.env.WEB_BASE_URL = "https://influence.example";

    try {
      const protectedResource = await app.request(
        "http://internal-caddy/.well-known/oauth-protected-resource/mcp",
      );
      expect(protectedResource.status).toBe(200);
      expect(await jsonObject(protectedResource)).toMatchObject({
        resource: DEPLOYED_RESOURCE_URI,
        authorization_servers: ["https://influence.example"],
      });
    } finally {
      restoreOptionalEnv("NODE_ENV", previousNodeEnv);
      restoreOptionalEnv("MCP_OAUTH_RESOURCE_URI", previousResource);
      restoreOptionalEnv("MCP_OAUTH_GAMES_RESOURCE_URI", previousLegacyGamesResource);
      restoreOptionalEnv("WEB_BASE_URL", previousWebBase);
    }
  });

  test("fails fast instead of publishing a loopback authorization endpoint in production", async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousResource = process.env.MCP_OAUTH_RESOURCE_URI;
    const previousWebBase = process.env.WEB_BASE_URL;

    process.env.NODE_ENV = "production";
    process.env.MCP_OAUTH_RESOURCE_URI = DEPLOYED_RESOURCE_URI;
    process.env.WEB_BASE_URL = "http://localhost:3001";

    try {
      const authorizationServer = await app.request(
        "http://internal-caddy/.well-known/oauth-authorization-server",
      );
      expect(authorizationServer.status).toBe(503);
      expect(await jsonObject(authorizationServer)).toMatchObject({
        error: "server_error",
        error_description: "WEB_BASE_URL must not use a loopback URL in production",
      });
    } finally {
      restoreOptionalEnv("NODE_ENV", previousNodeEnv);
      restoreOptionalEnv("MCP_OAUTH_RESOURCE_URI", previousResource);
      restoreOptionalEnv("WEB_BASE_URL", previousWebBase);
    }
  });

  test("audits MCP App provider and token-exchange redirect family", async () => {
    const token = await app.request("/api/oauth/mcp/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-mcp-app-provider": "chatgpt",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: "missing-client",
        redirect_uri: "http://127.0.0.1:49281/callback",
        resource: RESOURCE_URI,
        code: "missing-code",
        code_verifier: "verifier",
      }).toString(),
    });

    expect(token.status).toBe(400);
    expect(auditEvents).toContainEqual(expect.objectContaining({
      event: "mcp.oauth.token",
      providerId: "chatgpt",
      appStage: "callback_token_exchange",
      grantType: "authorization_code",
      redirectUriFamily: "loopback",
      result: "failure",
    }));
    expect(JSON.stringify(auditEvents)).not.toContain("verifier");
    expect(JSON.stringify(auditEvents)).not.toContain("missing-code");
  });

  test("classifies token-exchange redirect URI families for provider debugging", async () => {
    const cases: Array<{
      redirectUri?: string;
      expected?: McpOAuthAuditEvent["redirectUriFamily"];
    }> = [
      { redirectUri: "http://localhost:49281/callback", expected: "localhost" },
      { redirectUri: "https://chatgpt.example/oauth/callback", expected: "https" },
      { redirectUri: "myapp://callback", expected: "custom" },
      { redirectUri: "not a uri", expected: "unknown" },
      { redirectUri: undefined, expected: undefined },
    ];

    for (const testCase of cases) {
      auditEvents = [];
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        client_id: "missing-client",
        resource: RESOURCE_URI,
        code: "missing-code",
        code_verifier: "verifier",
      });
      if (testCase.redirectUri !== undefined) {
        body.set("redirect_uri", testCase.redirectUri);
      }

      const token = await app.request("/api/oauth/mcp/token", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-mcp-app-provider": "claude",
        },
        body: body.toString(),
      });

      expect(token.status).toBe(400);
      expect(auditEvents.at(-1)).toMatchObject({
        event: "mcp.oauth.token",
        providerId: "claude",
        appStage: "callback_token_exchange",
        redirectUriFamily: testCase.expected,
      });
    }
  });

  test("registers public OAuth clients for fresh games-scope client installs", async () => {
    const registration = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Codex MCP smoke client",
        redirect_uris: [DYNAMIC_REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: MCP_OAUTH_ALL_SCOPE,
        token_endpoint_auth_method: "none",
      }),
    });

    expect(registration.status).toBe(201);
    const registrationJson = await jsonObject(registration);
    expect(String(registrationJson.client_id).startsWith("influence-game-mcp-client-")).toBe(true);
    expect(registrationJson).toMatchObject({
      redirect_uris: [DYNAMIC_REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: MCP_OAUTH_ALL_SCOPE,
      token_endpoint_auth_method: "none",
    });

    const { token: sessionToken } = await createUserSession(db, NON_MCP_ADDRESS);
    const codeVerifier = "dynamic-client-verifier";
    const dynamicClientId = String(registrationJson.client_id);

    const preview = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify(authorizeBody({
        clientId: dynamicClientId,
        redirectUri: DYNAMIC_REDIRECT_URI,
        codeVerifier,
        scope: MCP_OAUTH_ALL_SCOPE,
        decision: "inspect",
      })),
    });

    expect(preview.status).toBe(200);
    expect(await jsonObject(preview)).toMatchObject({
      clientId: dynamicClientId,
      redirectUri: DYNAMIC_REDIRECT_URI,
      resource: RESOURCE_URI,
      scope: MCP_OAUTH_FULL_USER_SCOPE,
      selectedScopes: MCP_OAUTH_FULL_USER_SCOPE.split(" "),
      blockedScopes: [expect.objectContaining({ scope: "producer" })],
      authProfile: "subject",
      hasProducerRole: false,
    });

    const authorize = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify(authorizeBody({
        clientId: dynamicClientId,
        redirectUri: DYNAMIC_REDIRECT_URI,
        codeVerifier,
        scope: MCP_OAUTH_ALL_SCOPE,
        selectedScope: MCP_OAUTH_FULL_USER_SCOPE,
        state: "dynamic-state",
        decision: "approve",
      })),
    });
    expect(authorize.status).toBe(200);
    const redirect = new URL(String((await jsonObject(authorize)).redirectTo));
    expect(redirect.origin + redirect.pathname).toBe(DYNAMIC_REDIRECT_URI);
    expect(redirect.searchParams.get("iss")).toBe(new URL(RESOURCE_URI).origin);
    const code = redirect.searchParams.get("code");
    expect(code).toBeTruthy();

    const token = await app.request("/api/oauth/mcp/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: dynamicClientId,
        redirect_uri: DYNAMIC_REDIRECT_URI,
        resource: RESOURCE_URI,
        code: code!,
        code_verifier: codeVerifier,
      }).toString(),
    });

    expect(token.status).toBe(200);
    const tokenJson = await jsonObject(token);
    expect(tokenJson).toMatchObject({
      token_type: "Bearer",
      scope: MCP_OAUTH_FULL_USER_SCOPE,
      resource: RESOURCE_URI,
    });
    expect(typeof tokenJson.refresh_token).toBe("string");

    const introspection = await introspect(String(tokenJson.access_token));
    expect(await jsonObject(introspection)).toMatchObject({
      active: true,
      client_id: dynamicClientId,
      resource: RESOURCE_URI,
      scope: MCP_OAUTH_FULL_USER_SCOPE,
    });

    const registrationAudit = auditEvents.find((event) =>
      event.event === "mcp.oauth.register" && event.clientId === dynamicClientId
    );
    expect(registrationAudit).toEqual(expect.objectContaining({
      event: "mcp.oauth.register",
      clientId: dynamicClientId,
      scope: MCP_OAUTH_ALL_SCOPE,
      result: "success",
      status: 201,
    }));
    expect(registrationAudit).not.toHaveProperty("authProfile");
    expect(auditEvents).toContainEqual(expect.objectContaining({
      event: "mcp.oauth.authorize",
      clientId: dynamicClientId,
      resource: RESOURCE_URI,
      scope: MCP_OAUTH_FULL_USER_SCOPE,
      requestedScope: MCP_OAUTH_ALL_SCOPE,
      selectedScope: MCP_OAUTH_FULL_USER_SCOPE,
      authProfile: "subject",
      decision: "approve",
      result: "success",
      status: 200,
    }));
    expect(auditEvents).toContainEqual(expect.objectContaining({
      event: "mcp.oauth.token",
      clientId: dynamicClientId,
      resource: RESOURCE_URI,
      scope: MCP_OAUTH_FULL_USER_SCOPE,
      authProfile: "subject",
      grantType: "authorization_code",
      result: "success",
      status: 200,
    }));
  });

  test("keeps a walletless account's durable subject stable across browser sessions", async () => {
    const { userId, token: firstSession } = await createUserSession(db, null);
    const secondSession = await createSessionToken(userId);

    const preview = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(firstSession),
      body: JSON.stringify(authorizeBody({
        codeVerifier: "walletless-preview",
        scope: MCP_OAUTH_ALL_SCOPE,
        decision: "inspect",
      })),
    });
    expect(preview.status).toBe(200);
    expect(await jsonObject(preview)).toMatchObject({
      walletAddress: null,
      authProfile: "subject",
      hasProducerRole: false,
      scope: MCP_OAUTH_FULL_USER_SCOPE,
      blockedScopes: [expect.objectContaining({ scope: "producer" })],
    });
    expect(
      await db.select().from(schema.mcpOauthAuthorizationCodes),
    ).toHaveLength(0);

    let firstRefreshToken = "";
    for (const [sessionToken, label] of [
      [firstSession, "walletless-first"],
      [secondSession, "walletless-second"],
    ] as const) {
      const code = await authorizeCode(sessionToken, label, label);
      const exchanged = await exchangeCode(code, label);
      expect(exchanged.status).toBe(200);
      const exchangedJson = await jsonObject(exchanged);
      firstRefreshToken ||= String(exchangedJson.refresh_token);

      expect(await jsonObject(
        await introspect(String(exchangedJson.access_token)),
      )).toMatchObject({
        active: true,
        sub: userId,
        scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
        resource: RESOURCE_URI,
      });
    }

    const refreshed = await refreshAccess(firstRefreshToken);
    expect(refreshed.status).toBe(200);
    const refreshedJson = await jsonObject(refreshed);
    expect(await jsonObject(
      await introspect(String(refreshedJson.access_token)),
    )).toMatchObject({
      active: true,
      sub: userId,
      scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
      resource: RESOURCE_URI,
    });
  });

  test("rotates full-scope producer refresh tokens only while the role remains current", async () => {
    const registration = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Codex full-scope producer client",
        redirect_uris: [DYNAMIC_REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: MCP_OAUTH_ALL_SCOPE,
        token_endpoint_auth_method: "none",
      }),
    });

    expect(registration.status).toBe(201);
    const dynamicClientId = String((await jsonObject(registration)).client_id);
    const { token: sessionToken } = await createUserSession(db, MCP_ADDRESS, "producer");
    const code = await authorizeCode(sessionToken, "codex-full-scope", "codex-full-scope", {
      clientId: dynamicClientId,
      redirectUri: DYNAMIC_REDIRECT_URI,
      scope: MCP_OAUTH_ALL_SCOPE,
      selectedScope: MCP_OAUTH_ALL_SCOPE,
    });
    const token = await exchangeCode(code, "codex-full-scope", {
      clientId: dynamicClientId,
      redirectUri: DYNAMIC_REDIRECT_URI,
    });

    expect(token.status).toBe(200);
    const tokenJson = await jsonObject(token);
    expect(tokenJson).toMatchObject({
      token_type: "Bearer",
      expires_in: 3600,
      scope: MCP_OAUTH_ALL_SCOPE,
      resource: RESOURCE_URI,
    });
    expect(typeof tokenJson.refresh_token).toBe("string");
    const firstAccessToken = String(tokenJson.access_token);
    const firstRefreshToken = String(tokenJson.refresh_token);

    const refreshed = await refreshAccess(firstRefreshToken, {
      clientId: dynamicClientId,
      resource: RESOURCE_URI,
      scope: MCP_OAUTH_ALL_SCOPE,
    });
    expect(refreshed.status).toBe(200);
    const refreshedJson = await jsonObject(refreshed);
    expect(refreshedJson).toMatchObject({
      token_type: "Bearer",
      expires_in: 3600,
      scope: MCP_OAUTH_ALL_SCOPE,
      resource: RESOURCE_URI,
    });
    expect(typeof refreshedJson.refresh_token).toBe("string");
    const secondAccessToken = String(refreshedJson.access_token);
    const secondRefreshToken = String(refreshedJson.refresh_token);
    expect(secondRefreshToken).not.toBe(firstRefreshToken);

    await revokeRole(db, MCP_ADDRESS, "producer");

    const roleRevokedRefresh = await refreshAccess(secondRefreshToken, {
      clientId: dynamicClientId,
      resource: RESOURCE_URI,
      scope: MCP_OAUTH_ALL_SCOPE,
    });
    expect(roleRevokedRefresh.status).toBe(400);
    expect(await jsonObject(roleRevokedRefresh)).toMatchObject({
      error: "invalid_grant",
      error_description: "Producer role is no longer active for this user",
    });
    const [firstIntrospection, secondIntrospection] = await Promise.all([
      introspect(firstAccessToken),
      introspect(secondAccessToken),
    ]);
    expect(await jsonObject(firstIntrospection)).toEqual({ active: false });
    expect(await jsonObject(secondIntrospection)).toEqual({ active: false });
  });

  test("accepts code-owned Claude OAuth callback for dynamic and static clients", async () => {
    const registration = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude hosted connector",
        redirect_uris: [CLAUDE_REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
        token_endpoint_auth_method: "none",
      }),
    });
    expect(registration.status).toBe(201);
    const dynamicClientId = String((await jsonObject(registration)).client_id);

    const { token: sessionToken } = await createUserSession(db, NON_MCP_ADDRESS);
    const dynamicCode = await authorizeCode(sessionToken, "claude-dynamic", "claude-dynamic", {
      clientId: dynamicClientId,
      redirectUri: CLAUDE_REDIRECT_URI,
    });
    const dynamicToken = await exchangeCode(dynamicCode, "claude-dynamic", {
      clientId: dynamicClientId,
      redirectUri: CLAUDE_REDIRECT_URI,
    });
    expect(dynamicToken.status).toBe(200);
    expect(await jsonObject(dynamicToken)).toMatchObject({
      token_type: "Bearer",
      scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
      resource: RESOURCE_URI,
    });

    const staticCode = await authorizeCode(sessionToken, "claude-static", "claude-static", {
      redirectUri: CLAUDE_REDIRECT_URI,
    });
    const staticToken = await exchangeCode(staticCode, "claude-static", {
      redirectUri: CLAUDE_REDIRECT_URI,
    });
    expect(staticToken.status).toBe(200);
  });

  test("accepts Antigravity OAuth callback during registration and authorization while rejecting variants", async () => {
    const registration = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Google Antigravity",
        redirect_uris: [ANTIGRAVITY_REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(registration.status).toBe(201);
    const registrationJson = await jsonObject(registration);
    const dynamicClientId = String(registrationJson.client_id);
    expect(auditEvents.at(-1)?.registrationRedirectUris?.[0]).toMatchObject({
      protocol: "https",
      host: "antigravity.google",
      path: "/oauth-callback",
      hasQuery: false,
      providerId: "antigravity",
      matchSource: "provider_config",
    });
    expect(JSON.stringify(auditEvents)).not.toContain(ANTIGRAVITY_REDIRECT_URI);

    const { token: sessionToken } = await createUserSession(db, NON_MCP_ADDRESS);
    const code = await authorizeCode(sessionToken, "antigravity-verifier", "antigravity-state", {
      clientId: dynamicClientId,
      redirectUri: ANTIGRAVITY_REDIRECT_URI,
      scope: MCP_OAUTH_FULL_USER_SCOPE,
      selectedScope: MCP_OAUTH_FULL_USER_SCOPE,
    });
    const token = await exchangeCode(code, "antigravity-verifier", {
      clientId: dynamicClientId,
      redirectUri: ANTIGRAVITY_REDIRECT_URI,
    });
    expect(token.status).toBe(200);
    expect(await jsonObject(token)).toMatchObject({
      token_type: "Bearer",
      scope: MCP_OAUTH_FULL_USER_SCOPE,
      resource: RESOURCE_URI,
    });

    const rejectedUri = "https://antigravity.google/other-callback";
    const rejected = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Google Antigravity probe",
        redirect_uris: [rejectedUri],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(rejected.status).toBe(400);
    expect(await jsonObject(rejected)).toMatchObject({
      error: "invalid_redirect_uri",
    });
    expect(auditEvents.at(-1)?.registrationRedirectUris?.[0]).toMatchObject({
      protocol: "https",
      host: "antigravity.google",
      path: "/other-callback",
      providerId: "antigravity",
      matchSource: "rejected",
    });
    expect(JSON.stringify(auditEvents)).not.toContain(rejectedUri);
  });

  test("accepts Meta registration and rejects callback variants", async () => {
    const callback = "https://agent.meta.ai/api/hatch/oauth/callback";
    for (const uri of [callback, callback + "/", callback + "?extra=1", callback.replace("https:", "http:"), callback.replace("agent.meta.ai", "agent.meta.ai.evil.example")]) {
      const response = await app.request("/api/oauth/mcp/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "Meta / Muse", redirect_uris: [uri], scope: MCP_OAUTH_FULL_USER_SCOPE, token_endpoint_auth_method: "none" }),
      });
      expect(response.status).toBe(uri === callback ? 201 : 400);
      if (uri === callback) {
        expect(await jsonObject(response)).toMatchObject({ redirect_uris: [callback], scope: MCP_OAUTH_FULL_USER_SCOPE });
        expect(auditEvents.at(-1)?.registrationRedirectUris?.[0]).toMatchObject({ providerId: "meta", matchSource: "provider_config" });
      }
    }
  });

  test("accepts code-owned ChatGPT OAuth callbacks during dynamic registration", async () => {
    for (const chatGptRedirectUri of CHATGPT_REDIRECT_URIS) {
      const registration = await app.request("/api/oauth/mcp/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "ChatGPT connector",
          redirect_uris: [chatGptRedirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
          token_endpoint_auth_method: "none",
        }),
      });

      expect(registration.status).toBe(201);
      expect(await jsonObject(registration)).toMatchObject({
        redirect_uris: [chatGptRedirectUri],
        grant_types: ["authorization_code", "refresh_token"],
      });
      const audit = auditEvents.at(-1);
      expect(audit).toMatchObject({
        event: "mcp.oauth.register",
        result: "success",
        status: 201,
        registrationRedirectUriCount: 1,
        registrationGrantTypes: ["authorization_code", "refresh_token"],
        registrationResponseTypes: ["code"],
      });
      expect(audit?.registrationRedirectUris?.[0]).toMatchObject({
        protocol: "https",
        host: "chatgpt.com",
        path: new URL(chatGptRedirectUri).pathname,
        hasQuery: false,
        providerId: "chatgpt",
        matchSource: "provider_config",
      });
      expect(JSON.stringify(auditEvents)).not.toContain(chatGptRedirectUri);
    }
  });

  test("registers provider-hosted clients without explicit scope for action-level authorization", async () => {
    const registration = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "ChatGPT connector",
        redirect_uris: [CHATGPT_REDIRECT_URIS[1]],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });

    expect(registration.status).toBe(201);
    const registrationJson = await jsonObject(registration);
    expect(registrationJson).toMatchObject({
      redirect_uris: [CHATGPT_REDIRECT_URIS[1]],
      scope: MCP_OAUTH_SUPPORTED_SCOPE,
    });
    const dynamicClientId = String(registrationJson.client_id);
    const { token: sessionToken } = await createUserSession(db, MCP_ADDRESS, "producer");
    const mediaScope = "producer producer:media";
    const requestedScope = `${MCP_OAUTH_ALL_SCOPE} producer:media`;

    const preview = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify(authorizeBody({
        clientId: dynamicClientId,
        redirectUri: CHATGPT_REDIRECT_URIS[1],
        codeVerifier: "provider-action-scopes",
        scope: requestedScope,
        decision: "inspect",
      })),
    });

    expect(preview.status).toBe(200);
    expect(await jsonObject(preview)).toMatchObject({
      clientId: dynamicClientId,
      redirectUri: CHATGPT_REDIRECT_URIS[1],
      scope: MCP_OAUTH_FULL_USER_SCOPE,
      selectedScopes: MCP_OAUTH_FULL_USER_SCOPE.split(" "),
      blockedScopes: [],
      hasProducerRole: true,
      grantableScopes: expect.arrayContaining([expect.objectContaining({ scope: "producer:media", requiredScopes: ["producer"] })]),
    });
    const code = await authorizeCode(sessionToken, "media-consent-verifier", "media-consent-state", {
      clientId: dynamicClientId, redirectUri: CHATGPT_REDIRECT_URIS[1], scope: requestedScope, selectedScope: mediaScope,
    });
    const token = await exchangeCode(code, "media-consent-verifier", { clientId: dynamicClientId, redirectUri: CHATGPT_REDIRECT_URIS[1] });
    expect(token.status).toBe(200);
    expect(await jsonObject(token)).toMatchObject({ scope: mediaScope });
    expect(auditEvents).toContainEqual(expect.objectContaining({
      event: "mcp.oauth.register",
      clientId: dynamicClientId,
      scope: MCP_OAUTH_SUPPORTED_SCOPE,
      result: "success",
    }));
  });

  test("preserves reselected scopes and honors partial consent during provider step-up", async () => {
    const registration = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "ChatGPT step-up connector",
        redirect_uris: [CHATGPT_REDIRECT_URIS[1]],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });

    expect(registration.status).toBe(201);
    const registrationJson = await jsonObject(registration);
    expect(registrationJson.scope).toBe(MCP_OAUTH_SUPPORTED_SCOPE);
    const dynamicClientId = String(registrationJson.client_id);
    const { token: sessionToken } = await createUserSession(db, NON_MCP_ADDRESS);

    const preservedCode = await authorizeCode(
      sessionToken,
      "provider-step-up-preserved",
      "provider-step-up-preserved",
      {
        clientId: dynamicClientId,
        redirectUri: CHATGPT_REDIRECT_URIS[1],
        scope: MCP_OAUTH_FULL_USER_SCOPE,
        selectedScope: MCP_OAUTH_FULL_USER_SCOPE,
      },
    );
    const preservedToken = await exchangeCode(preservedCode, "provider-step-up-preserved", {
      clientId: dynamicClientId,
      redirectUri: CHATGPT_REDIRECT_URIS[1],
    });
    expect(preservedToken.status).toBe(200);
    expect(await jsonObject(preservedToken)).toMatchObject({
      scope: MCP_OAUTH_FULL_USER_SCOPE,
      resource: RESOURCE_URI,
    });

    const partialScope = "agents:read agents:write";
    const partialCode = await authorizeCode(
      sessionToken,
      "provider-step-up-partial",
      "provider-step-up-partial",
      {
        clientId: dynamicClientId,
        redirectUri: CHATGPT_REDIRECT_URIS[1],
        scope: MCP_OAUTH_FULL_USER_SCOPE,
        selectedScope: partialScope,
      },
    );
    const partialToken = await exchangeCode(partialCode, "provider-step-up-partial", {
      clientId: dynamicClientId,
      redirectUri: CHATGPT_REDIRECT_URIS[1],
    });
    expect(partialToken.status).toBe(200);
    const partialTokenJson = await jsonObject(partialToken);
    expect(partialTokenJson).toMatchObject({
      scope: partialScope,
      resource: RESOURCE_URI,
    });
    expect(typeof partialTokenJson.refresh_token).toBe("string");
    expect(auditEvents).toContainEqual(expect.objectContaining({
      event: "mcp.oauth.authorize",
      clientId: dynamicClientId,
      requestedScope: MCP_OAUTH_FULL_USER_SCOPE,
      selectedScope: partialScope,
      scope: partialScope,
      result: "success",
    }));
  });

  test("rejects unrequested, dependency-invalid, and role-ineligible step-up selections", async () => {
    const registration = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "ChatGPT step-up selection client",
        redirect_uris: [CHATGPT_REDIRECT_URIS[1]],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(registration.status).toBe(201);
    const dynamicClientId = String((await jsonObject(registration)).client_id);
    const { token: sessionToken } = await createUserSession(db, NON_MCP_ADDRESS);

    const unrequested = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify(authorizeBody({
        clientId: dynamicClientId,
        redirectUri: CHATGPT_REDIRECT_URIS[1],
        scope: "agents:read agents:write",
        selectedScope: MCP_OAUTH_FULL_USER_SCOPE,
        decision: "approve",
      })),
    });
    expect(unrequested.status).toBe(400);
    expect(await jsonObject(unrequested)).toMatchObject({
      error: "invalid_scope",
      error_description: "selected_scope must be a subset of the requested MCP scopes",
    });

    const dependencyInvalid = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify(authorizeBody({
        clientId: dynamicClientId,
        redirectUri: CHATGPT_REDIRECT_URIS[1],
        scope: MCP_OAUTH_FULL_USER_SCOPE,
        selectedScope: "agents:write",
        decision: "approve",
      })),
    });
    expect(dependencyInvalid.status).toBe(400);
    expect(await jsonObject(dependencyInvalid)).toMatchObject({
      error: "invalid_scope",
      error_description: "agents:write requires agents:read",
    });

    const roleIneligible = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify(authorizeBody({
        clientId: dynamicClientId,
        redirectUri: CHATGPT_REDIRECT_URIS[1],
        scope: MCP_OAUTH_ALL_SCOPE,
        selectedScope: MCP_OAUTH_ALL_SCOPE,
        decision: "approve",
      })),
    });
    expect(roleIneligible.status).toBe(403);
    expect(await jsonObject(roleIneligible)).toMatchObject({
      error: "access_denied",
      error_description: "selected_scope includes an MCP scope the current user cannot grant",
    });

    const rows = await db.select().from(schema.mcpOauthAuthorizationCodes);
    expect(rows).toHaveLength(0);
  });

  test("registers omitted scope with the full supported envelope for generic clients", async () => {
    const registration = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Generic MCP client",
        redirect_uris: [DYNAMIC_REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });

    expect(registration.status).toBe(201);
    const registrationJson = await jsonObject(registration);
    expect(registrationJson).toMatchObject({
      redirect_uris: [DYNAMIC_REDIRECT_URI],
      scope: MCP_OAUTH_SUPPORTED_SCOPE,
    });
    const dynamicClientId = String(registrationJson.client_id);
    const registeredClients = await db
      .select({ scope: schema.mcpOauthClients.scope })
      .from(schema.mcpOauthClients)
      .where(eq(schema.mcpOauthClients.clientId, dynamicClientId));
    expect(registeredClients).toEqual([{ scope: MCP_OAUTH_SUPPORTED_SCOPE }]);
    const { token: sessionToken } = await createUserSession(db, NON_MCP_ADDRESS);

    const preview = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify(authorizeBody({
        clientId: dynamicClientId,
        redirectUri: DYNAMIC_REDIRECT_URI,
        codeVerifier: "generic-default-scope",
        scope: MCP_OAUTH_ALL_SCOPE,
        decision: "inspect",
      })),
    });

    expect(preview.status).toBe(200);
    expect(await jsonObject(preview)).toMatchObject({
      clientId: dynamicClientId,
      redirectUri: DYNAMIC_REDIRECT_URI,
      scope: MCP_OAUTH_FULL_USER_SCOPE,
      selectedScopes: MCP_OAUTH_FULL_USER_SCOPE.split(" "),
      blockedScopes: [expect.objectContaining({ scope: MCP_OAUTH_SCOPE })],
      authProfile: "subject",
      hasProducerRole: false,
    });

    const roleIneligible = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify(authorizeBody({
        clientId: dynamicClientId,
        redirectUri: DYNAMIC_REDIRECT_URI,
        codeVerifier: "generic-default-scope",
        scope: MCP_OAUTH_ALL_SCOPE,
        selectedScope: MCP_OAUTH_ALL_SCOPE,
        decision: "approve",
      })),
    });
    expect(roleIneligible.status).toBe(403);
    expect(await jsonObject(roleIneligible)).toMatchObject({
      error: "access_denied",
      error_description: "selected_scope includes an MCP scope the current user cannot grant",
    });
  });

  test("accepts code-owned Grok OAuth callback during dynamic registration", async () => {
    const registration = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Grok connector",
        redirect_uris: [GROK_REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
        token_endpoint_auth_method: "none",
      }),
    });

    expect(registration.status).toBe(201);
    expect(await jsonObject(registration)).toMatchObject({
      redirect_uris: [GROK_REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
    });
    const audit = auditEvents.at(-1);
    expect(audit).toMatchObject({
      event: "mcp.oauth.register",
      result: "success",
      status: 201,
      registrationRedirectUriCount: 1,
      registrationGrantTypes: ["authorization_code", "refresh_token"],
      registrationResponseTypes: ["code"],
    });
    expect(audit?.registrationRedirectUris?.[0]).toMatchObject({
      protocol: "https",
      host: "grok.com",
      path: "/connectors-oauth-exchange-code/",
      hasQuery: false,
      providerId: "grok",
      matchSource: "provider_config",
    });
    expect(JSON.stringify(auditEvents)).not.toContain(GROK_REDIRECT_URI);
  });

  test("authorizes Grok when it omits resource and keeps issued tokens resource-bound", async () => {
    const registration = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Grok connector",
        redirect_uris: [GROK_REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
        token_endpoint_auth_method: "none",
      }),
    });
    expect(registration.status).toBe(201);
    const dynamicClientId = String((await jsonObject(registration)).client_id);
    const { token: sessionToken } = await createUserSession(db, NON_MCP_ADDRESS);
    const codeVerifier = "grok-no-resource-verifier";
    const authorizationRequest = {
      response_type: "code",
      client_id: dynamicClientId,
      redirect_uri: GROK_REDIRECT_URI,
      scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
      state: "grok-no-resource-state",
      code_challenge: pkceS256(codeVerifier),
      code_challenge_method: "S256",
    };

    const preview = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify({ ...authorizationRequest, decision: "inspect" }),
    });

    expect(preview.status).toBe(200);
    expect(await jsonObject(preview)).toMatchObject({
      clientId: dynamicClientId,
      redirectUri: GROK_REDIRECT_URI,
      resource: RESOURCE_URI,
      scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
      authProfile: "subject",
    });

    const authorize = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify({
        ...authorizationRequest,
        decision: "approve",
        selected_scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
      }),
    });

    expect(authorize.status).toBe(200);
    const redirect = new URL(String((await jsonObject(authorize)).redirectTo));
    expect(redirect.origin + redirect.pathname).toBe(GROK_REDIRECT_URI);
    const code = redirect.searchParams.get("code");
    expect(code).toBeTruthy();

    const token = await app.request("/api/oauth/mcp/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: dynamicClientId,
        redirect_uri: GROK_REDIRECT_URI,
        code: code!,
        code_verifier: codeVerifier,
      }).toString(),
    });

    expect(token.status).toBe(200);
    const tokenJson = await jsonObject(token);
    expect(tokenJson).toMatchObject({
      token_type: "Bearer",
      scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
      resource: RESOURCE_URI,
    });
    expect(typeof tokenJson.refresh_token).toBe("string");
    expect(auditEvents).toContainEqual(expect.objectContaining({
      event: "mcp.oauth.authorize",
      clientId: dynamicClientId,
      resource: RESOURCE_URI,
      scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
      authProfile: "subject",
      result: "success",
      status: 200,
    }));
    expect(auditEvents).toContainEqual(expect.objectContaining({
      event: "mcp.oauth.token",
      clientId: dynamicClientId,
      resource: RESOURCE_URI,
      scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
      authProfile: "subject",
      grantType: "authorization_code",
      result: "success",
      status: 200,
    }));
  });

  test("registers and authorizes Gemini user-bound custom MCP callbacks while pinning each client to its exact URI", async () => {
    const registration = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Gemini Custom MCP",
        redirect_uris: [...GEMINI_REDIRECT_URIS],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });

    expect(registration.status).toBe(201);
    const registrationJson = await jsonObject(registration);
    expect(registrationJson).toMatchObject({
      redirect_uris: [...GEMINI_REDIRECT_URIS],
      grant_types: ["authorization_code", "refresh_token"],
      scope: MCP_OAUTH_SUPPORTED_SCOPE,
      token_endpoint_auth_method: "none",
    });
    const dynamicClientId = String(registrationJson.client_id);
    const registerAudit = auditEvents.at(-1);
    expect(registerAudit).toMatchObject({
      event: "mcp.oauth.register",
      result: "success",
      status: 201,
      registrationRedirectUriCount: 6,
    });
    expect(registerAudit?.registrationRedirectUris).toHaveLength(6);
    expect(registerAudit?.registrationRedirectUris?.[2]).toMatchObject({
      protocol: "https",
      host: "oauth-redirect.googleusercontent.com",
      path: "/r/user_bound_custom-mcp-29176efe67341fa121da5419",
      hasQuery: false,
      providerId: "gemini",
      matchSource: "provider_config",
    });
    expect(registerAudit?.registrationRedirectUris?.[5]).toMatchObject({
      protocol: "https",
      host: "oauth-redirect.googleusercontent.com",
      path: "/a/user_bound_custom-mcp-29176efe67341fa121da5419",
      hasQuery: false,
      providerId: "gemini",
      matchSource: "provider_config",
    });
    for (const uri of GEMINI_REDIRECT_URIS) {
      expect(JSON.stringify(auditEvents)).not.toContain(uri);
    }

    const { token: sessionToken } = await createUserSession(db, NON_MCP_ADDRESS);
    const crossClientAttempt = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify({
        response_type: "code",
        client_id: dynamicClientId,
        redirect_uri: GEMINI_OTHER_USER_REDIRECT_URI,
        scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
        state: "gemini-cross-client-state",
        code_challenge: pkceS256("gemini-cross-client-verifier"),
        code_challenge_method: "S256",
        decision: "inspect",
      }),
    });
    expect(crossClientAttempt.status).toBe(400);
    expect(await jsonObject(crossClientAttempt)).toMatchObject({
      error: "invalid_request",
      error_description: "redirect_uri is not registered for this client",
    });

    const codeVerifier = "gemini-pkce-verifier";
    const authorize = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify({
        response_type: "code",
        client_id: dynamicClientId,
        redirect_uri: GEMINI_REDIRECT_URI,
        scope: MCP_OAUTH_FULL_USER_SCOPE,
        selected_scope: MCP_OAUTH_FULL_USER_SCOPE,
        state: "gemini-oauth-state",
        code_challenge: pkceS256(codeVerifier),
        code_challenge_method: "S256",
        decision: "approve",
      }),
    });
    expect(authorize.status).toBe(200);
    const redirect = new URL(String((await jsonObject(authorize)).redirectTo));
    expect(redirect.origin + redirect.pathname).toBe(GEMINI_REDIRECT_URI);
    expect(redirect.searchParams.get("state")).toBe("gemini-oauth-state");
    expect(redirect.searchParams.get("iss")).toBe(new URL(RESOURCE_URI).origin);
    const code = redirect.searchParams.get("code");
    expect(code).toBeTruthy();

    const token = await app.request("/api/oauth/mcp/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: dynamicClientId,
        redirect_uri: GEMINI_REDIRECT_URI,
        code: code!,
        code_verifier: codeVerifier,
      }).toString(),
    });
    expect(token.status).toBe(200);
    const tokenJson = await jsonObject(token);
    expect(tokenJson).toMatchObject({
      token_type: "Bearer",
      scope: MCP_OAUTH_FULL_USER_SCOPE,
      resource: RESOURCE_URI,
    });
    expect(typeof tokenJson.refresh_token).toBe("string");

    const arbitraryGoogleProject =
      "https://oauth-redirect.googleusercontent.com/r/some-third-party-gcp-project";
    const rejected = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Arbitrary Google Account Linking project",
        redirect_uris: [arbitraryGoogleProject],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
        token_endpoint_auth_method: "none",
      }),
    });
    expect(rejected.status).toBe(400);
    expect(await jsonObject(rejected)).toMatchObject({
      error: "invalid_redirect_uri",
    });
    expect(auditEvents.at(-1)?.registrationRedirectUris?.[0]).toMatchObject({
      protocol: "https",
      host: "oauth-redirect.googleusercontent.com",
      path: "/r/some-third-party-gcp-project",
      hasQuery: false,
      providerId: "gemini",
      matchSource: "rejected",
    });
    expect(JSON.stringify(auditEvents)).not.toContain(arbitraryGoogleProject);
  });

  test("audits rejected hosted redirect URIs without logging the full callback", async () => {
    const chatGptRedirectUri = "https://chatgpt.com/mcp/oauth/callback";
    const registration = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "ChatGPT connector probe",
        redirect_uris: [chatGptRedirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
        token_endpoint_auth_method: "none",
      }),
    });

    expect(registration.status).toBe(400);
    expect(await jsonObject(registration)).toMatchObject({
      error: "invalid_redirect_uri",
    });
    const audit = auditEvents.at(-1);
    expect(audit).toMatchObject({
      event: "mcp.oauth.register",
      result: "failure",
      status: 400,
      denialReason: "invalid_redirect_uri",
      registrationRedirectUriCount: 1,
      registrationGrantTypes: ["authorization_code", "refresh_token"],
      registrationResponseTypes: ["code"],
    });
    expect(audit?.registrationRedirectUris?.[0]).toMatchObject({
      protocol: "https",
      host: "chatgpt.com",
      path: "/mcp/oauth/callback",
      hasQuery: false,
      providerId: "chatgpt",
      matchSource: "rejected",
    });
    expect(audit?.registrationRedirectUris?.[0]?.uriHash).toMatch(/^sha256:/);
    expect(JSON.stringify(auditEvents)).not.toContain(chatGptRedirectUri);
  });

  test("rotates games refresh tokens and revokes the family on reuse", async () => {
    const { token: sessionToken } = await createUserSession(db, NON_MCP_ADDRESS);
    const code = await authorizeCode(sessionToken, "refresh-rotation", "refresh-rotation");
    const firstExchange = await exchangeCode(code, "refresh-rotation");
    expect(firstExchange.status).toBe(200);
    const firstJson = await jsonObject(firstExchange);
    const firstAccessToken = String(firstJson.access_token);
    const firstRefreshToken = String(firstJson.refresh_token);
    expect(firstRefreshToken).toBeTruthy();

    const refresh = await refreshAccess(firstRefreshToken, {
      providerId: "grok",
      correlationId: "refresh-correlation",
    });
    expect(refresh.status).toBe(200);
    const refreshJson = await jsonObject(refresh);
    const secondAccessToken = String(refreshJson.access_token);
    const secondRefreshToken = String(refreshJson.refresh_token);
    expect(secondAccessToken).toBeTruthy();
    expect(secondRefreshToken).toBeTruthy();
    expect(secondRefreshToken).not.toBe(firstRefreshToken);

    const secondIntrospection = await introspect(secondAccessToken);
    expect(await jsonObject(secondIntrospection)).toMatchObject({
      active: true,
      resource: RESOURCE_URI,
      scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
    });

    expect(auditEvents).toContainEqual(expect.objectContaining({
      event: "mcp.oauth.token",
      correlationId: "refresh-correlation",
      providerId: "grok",
      appStage: "token_refresh",
      grantType: "refresh_token",
      result: "success",
      status: 200,
    }));
    expect(JSON.stringify(auditEvents)).not.toContain(firstRefreshToken);
    expect(JSON.stringify(auditEvents)).not.toContain(secondRefreshToken);

    const reuse = await refreshAccess(firstRefreshToken);
    expect(reuse.status).toBe(400);
    expect(await jsonObject(reuse)).toMatchObject({
      error: "invalid_grant",
      error_description: "Refresh token has already been used",
    });

    expect(await jsonObject(await introspect(firstAccessToken))).toEqual({ active: false });
    expect(await jsonObject(await introspect(secondAccessToken))).toEqual({ active: false });
  });

  test("rejects refresh-token client, resource, scope, expired, and revoked mismatches", async () => {
    const { token: sessionToken } = await createUserSession(db, NON_MCP_ADDRESS);
    const code = await authorizeCode(sessionToken, "refresh-mismatch", "refresh-mismatch");
    const exchanged = await exchangeCode(code, "refresh-mismatch");
    expect(exchanged.status).toBe(200);
    const refreshToken = String((await jsonObject(exchanged)).refresh_token);

    const wrongClient = await refreshAccess(refreshToken, { clientId: "other-client" });
    expect(wrongClient.status).toBe(400);
    expect(await jsonObject(wrongClient)).toMatchObject({
      error: "invalid_grant",
      error_description: "Refresh token does not match this token request",
    });

    const wrongResource = await refreshAccess(refreshToken, { resource: "https://example.com/mcp" });
    expect(wrongResource.status).toBe(400);
    expect(await jsonObject(wrongResource)).toMatchObject({
      error: "invalid_target",
      error_description: "resource must match the canonical MCP resource",
    });

    const wrongScope = await refreshAccess(refreshToken, { scope: MCP_OAUTH_SCOPE });
    expect(wrongScope.status).toBe(400);
    expect(await jsonObject(wrongScope)).toMatchObject({
      error: "invalid_grant",
      error_description: "Refresh token does not match this token request",
    });

    await db
      .update(schema.mcpOauthRefreshTokens)
      .set({ expiresAt: "2000-01-01T00:00:00.000Z" })
      .where(eq(schema.mcpOauthRefreshTokens.tokenHash, hashOpaqueSecret(refreshToken)));

    const expired = await refreshAccess(refreshToken);
    expect(expired.status).toBe(400);
    expect(await jsonObject(expired)).toMatchObject({
      error: "invalid_grant",
      error_description: "Refresh token has expired",
    });

    await db
      .update(schema.mcpOauthRefreshTokens)
      .set({ expiresAt: "2099-01-01T00:00:00.000Z", revokedAt: "2026-06-28T00:00:00.000Z" })
      .where(eq(schema.mcpOauthRefreshTokens.tokenHash, hashOpaqueSecret(refreshToken)));

    const revoked = await refreshAccess(refreshToken);
    expect(revoked.status).toBe(400);
    expect(await jsonObject(revoked)).toMatchObject({
      error: "invalid_grant",
      error_description: "Refresh token has been revoked",
    });
  });

  test("revokes access tokens, refresh-token families, and unknown tokens safely", async () => {
    const { token: sessionToken } = await createUserSession(db, NON_MCP_ADDRESS);

    const accessCode = await authorizeCode(sessionToken, "revoke-access", "revoke-access");
    const accessExchange = await exchangeCode(accessCode, "revoke-access");
    const accessToken = String((await jsonObject(accessExchange)).access_token);

    const revokeAccess = await revokeToken(accessToken, "access_token");
    expect(revokeAccess.status).toBe(200);
    expect(await jsonObject(revokeAccess)).toEqual({});
    expect(await jsonObject(await introspect(accessToken))).toEqual({ active: false });

    const familyCode = await authorizeCode(sessionToken, "revoke-family", "revoke-family");
    const familyExchange = await exchangeCode(familyCode, "revoke-family");
    const familyJson = await jsonObject(familyExchange);
    const familyAccessToken = String(familyJson.access_token);
    const familyRefreshToken = String(familyJson.refresh_token);

    const revokeRefresh = await revokeToken(familyRefreshToken, "refresh_token");
    expect(revokeRefresh.status).toBe(200);
    expect(await jsonObject(revokeRefresh)).toEqual({});
    expect(await jsonObject(await introspect(familyAccessToken))).toEqual({ active: false });

    const unknown = await revokeToken("unknown-token", "refresh_token");
    expect(unknown.status).toBe(200);
    expect(await jsonObject(unknown)).toEqual({});
    expect(auditEvents).toContainEqual(expect.objectContaining({
      event: "mcp.oauth.revoke",
      result: "success",
      status: 200,
    }));
  });

  test("prevents dynamic clients from authorizing scopes they did not register", async () => {
    const registration = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Games-only Codex client",
        redirect_uris: [DYNAMIC_REDIRECT_URI],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
        token_endpoint_auth_method: "none",
      }),
    });
    expect(registration.status).toBe(201);
    const dynamicClientId = String((await jsonObject(registration)).client_id);
    const { token: sessionToken } = await createUserSession(db, MCP_ADDRESS, "producer");

    const producerAuthorize = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify(authorizeBody({
        clientId: dynamicClientId,
        redirectUri: DYNAMIC_REDIRECT_URI,
        scope: MCP_OAUTH_SCOPE,
        resource: PRODUCER_RESOURCE_URI,
        decision: "approve",
      })),
    });

    expect(producerAuthorize.status).toBe(400);
    expect(await jsonObject(producerAuthorize)).toEqual({
      error: "invalid_scope",
      error_description: "scope is not registered for this client",
    });
    expect(auditEvents).toContainEqual(expect.objectContaining({
      event: "mcp.oauth.authorize",
      clientId: dynamicClientId,
      resource: PRODUCER_RESOURCE_URI,
      scope: MCP_OAUTH_SCOPE,
      authProfile: "producer",
      result: "failure",
      status: 400,
      denialReason: "invalid_scope",
    }));
    const rows = await db.select().from(schema.mcpOauthAuthorizationCodes);
    expect(rows).toHaveLength(0);
  });

  test("accepts a loopback redirect on a different port but not a different path", async () => {
    const registration = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Ephemeral-port local client",
        redirect_uris: ["http://127.0.0.1:40001/oauth/callback/nonce"],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        scope: MCP_OAUTH_DEFAULT_READ_SCOPE,
        token_endpoint_auth_method: "none",
      }),
    });
    expect(registration.status).toBe(201);
    const dynamicClientId = String((await jsonObject(registration)).client_id);
    const { token: sessionToken } = await createUserSession(db, NON_MCP_ADDRESS);

    const portVariant = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify(authorizeBody({
        clientId: dynamicClientId,
        redirectUri: "http://127.0.0.1:51234/oauth/callback/nonce",
      })),
    });
    expect(portVariant.status).toBe(200);

    const pathVariant = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify(authorizeBody({
        clientId: dynamicClientId,
        redirectUri: "http://127.0.0.1:51234/oauth/callback/other",
      })),
    });
    expect(pathVariant.status).toBe(400);
    expect(await jsonObject(pathVariant)).toEqual({
      error: "invalid_request",
      error_description: "redirect_uri is not registered for this client",
    });
  });

  test("issues and introspects a global producer mcp token for users with the producer role", async () => {
    const { userId, token: sessionToken } = await createUserSession(db, MCP_ADDRESS, "producer");
    const codeVerifier = "local-helper-verifier";
    const state = "state-happy-path";

    const preview = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify(authorizeBody({
        codeVerifier,
        state,
        scope: MCP_OAUTH_SCOPE,
        resource: PRODUCER_RESOURCE_URI,
        decision: "inspect",
      })),
    });

    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({
      clientId: MCP_OAUTH_CLIENT_ID,
      resource: PRODUCER_RESOURCE_URI,
      scope: "",
      authProfile: "subject",
      defaultSelectedScopes: [],
      selectedScopes: [],
      grantableScopes: [expect.objectContaining({ scope: MCP_OAUTH_SCOPE })],
      hasProducerRole: true,
      walletAddress: MCP_ADDRESS,
    });

    const authorize = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify(authorizeBody({
        codeVerifier,
        state,
        scope: MCP_OAUTH_SCOPE,
        resource: PRODUCER_RESOURCE_URI,
        decision: "approve",
      })),
    });

    expect(authorize.status).toBe(200);
    const redirectTo = String((await jsonObject(authorize)).redirectTo);
    const redirect = new URL(redirectTo);
    expect(redirect.origin + redirect.pathname).toBe(REDIRECT_URI);
    expect(redirect.searchParams.get("state")).toBe(state);
    const code = redirect.searchParams.get("code");
    expect(code).toBeTruthy();

    const token = await app.request("/api/oauth/mcp/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: MCP_OAUTH_CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        resource: PRODUCER_RESOURCE_URI,
        code: code!,
        code_verifier: codeVerifier,
      }).toString(),
    });

    expect(token.status).toBe(200);
    const tokenJson = await jsonObject(token);
    expect(tokenJson).toMatchObject({
      token_type: "Bearer",
      expires_in: 3600,
      scope: MCP_OAUTH_SCOPE,
      audience: "game-mcp",
      purpose: "mcp_access",
      resource: PRODUCER_RESOURCE_URI,
    });
    expect(typeof tokenJson.access_token).toBe("string");
    expect(typeof tokenJson.refresh_token).toBe("string");

    const introspection = await introspect(tokenJson.access_token as string);
    expect(introspection.status).toBe(200);
    expect(await jsonObject(introspection)).toMatchObject({
      active: true,
      iss: "influence-game-mcp",
      aud: "game-mcp",
      resource: PRODUCER_RESOURCE_URI,
      scope: MCP_OAUTH_SCOPE,
      token_type: "Bearer",
      purpose: "mcp_access",
    });

    const appSessionCheck = await app.request("/api/auth/me", {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
    expect(appSessionCheck.status).toBe(401);

    expect(auditEvents).toContainEqual(expect.objectContaining({
      event: "mcp.oauth.authorize",
      userId,
      walletAddress: MCP_ADDRESS,
      clientId: MCP_OAUTH_CLIENT_ID,
      resource: PRODUCER_RESOURCE_URI,
      scope: MCP_OAUTH_SCOPE,
      authProfile: "producer",
      decision: "approve",
      result: "success",
      status: 200,
    }));
    expect(auditEvents).toContainEqual(expect.objectContaining({
      event: "mcp.oauth.token",
      userId,
      walletAddress: MCP_ADDRESS,
      clientId: MCP_OAUTH_CLIENT_ID,
      resource: PRODUCER_RESOURCE_URI,
      scope: MCP_OAUTH_SCOPE,
      authProfile: "producer",
      result: "success",
      status: 200,
    }));
    expect(auditEvents).toContainEqual(expect.objectContaining({
      event: "mcp.oauth.introspect",
      userId,
      clientId: MCP_OAUTH_CLIENT_ID,
      resource: PRODUCER_RESOURCE_URI,
      scope: MCP_OAUTH_SCOPE,
      authProfile: "producer",
      result: "success",
      active: true,
      status: 200,
    }));

    const serializedAudit = JSON.stringify(auditEvents);
    expect(serializedAudit).not.toContain(code!);
    expect(serializedAudit).not.toContain(String(tokenJson.access_token));
    expect(serializedAudit).not.toContain(codeVerifier);
    expect(serializedAudit).not.toContain(INTROSPECTION_SECRET);
    expect(serializedAudit).not.toContain("Authorization");
  });

  test("refuses producer authorization for users without the producer role", async () => {
    const { token: sessionToken } = await createUserSession(db, NON_MCP_ADDRESS);

    const authorize = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify(authorizeBody({
        scope: MCP_OAUTH_SCOPE,
        resource: PRODUCER_RESOURCE_URI,
        decision: "approve",
      })),
    });

    expect(authorize.status).toBe(403);
    const body = await jsonObject(authorize);
    expect(body.error).toBe("access_denied");
    const redirect = new URL(String(body.redirectTo));
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("state")).toBe("test-state");
    expect(redirect.searchParams.get("iss")).toBe(new URL(RESOURCE_URI).origin);
  });

  test("re-checks producer role after consent preview and before approval", async () => {
    const { token: sessionToken } = await createUserSession(db, MCP_ADDRESS, "producer");
    const scope = `${MCP_OAUTH_ALL_SCOPE} producer:media`;
    const preview = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify(authorizeBody({
        scope,
        decision: "inspect",
      })),
    });
    expect(preview.status).toBe(200);
    expect(await jsonObject(preview)).toMatchObject({
      hasProducerRole: true,
      blockedScopes: [],
    });

    await revokeRole(db, MCP_ADDRESS, "producer");

    const authorize = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify(authorizeBody({
        scope,
        selectedScope: scope,
        decision: "approve",
      })),
    });
    expect(authorize.status).toBe(403);
    expect(await jsonObject(authorize)).toMatchObject({
      error: "access_denied",
      error_description: "selected_scope includes an MCP scope the current user cannot grant",
    });

    const rows = await db.select().from(schema.mcpOauthAuthorizationCodes);
    expect(rows).toHaveLength(0);
  });

  test("accepts equivalent loopback resource aliases for local authorization", async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousResource = process.env.MCP_OAUTH_RESOURCE_URI;
    const previousWebBase = process.env.WEB_BASE_URL;
    const { token: sessionToken } = await createUserSession(db, MCP_ADDRESS);

    process.env.NODE_ENV = "development";
    process.env.MCP_OAUTH_RESOURCE_URI = "http://localhost:3000/mcp";
    process.env.WEB_BASE_URL = "http://localhost:3001";

    try {
      const authorize = await app.request("/api/oauth/mcp/authorize", {
        method: "POST",
        headers: jsonAuthHeaders(sessionToken),
        body: JSON.stringify(authorizeBody({
          resource: "http://127.0.0.1:3000/mcp",
          decision: "inspect",
        })),
      });

      expect(authorize.status).toBe(200);
      expect(await jsonObject(authorize)).toMatchObject({
        resource: "http://localhost:3000/mcp",
      });
    } finally {
      restoreOptionalEnv("NODE_ENV", previousNodeEnv);
      restoreOptionalEnv("MCP_OAUTH_RESOURCE_URI", previousResource);
      restoreOptionalEnv("WEB_BASE_URL", previousWebBase);
    }
  });

  test("rejects invalid authorization inputs without issuing a code", async () => {
    const { token: sessionToken } = await createUserSession(db, MCP_ADDRESS, "producer");

    const invalidScope = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify({
        ...authorizeBody({ decision: "approve" }),
        scope: "producer profile",
      }),
    });
    expect(invalidScope.status).toBe(400);
    const invalidScopeBody = await jsonObject(invalidScope);
    expect(invalidScopeBody.error).toBe("invalid_scope");
    expect(new URL(String(invalidScopeBody.redirectTo)).searchParams.get("error")).toBe(
      "invalid_scope",
    );
    expect(auditEvents).toContainEqual(expect.objectContaining({
      event: "mcp.oauth.authorize",
      clientId: MCP_OAUTH_CLIENT_ID,
      scope: "producer profile",
      result: "failure",
      status: 400,
      denialReason: "invalid_scope",
    }));

    const unsafeRedirectError = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify({
        ...authorizeBody({
          clientId: "unregistered-client",
          redirectUri: "https://example.com/oauth/callback",
          decision: "approve",
        }),
        scope: "producer profile",
      }),
    });
    expect(unsafeRedirectError.status).toBe(400);
    expect(await jsonObject(unsafeRedirectError)).toEqual({
      error: "invalid_scope",
      error_description: "scope must include one or more supported MCP scopes",
    });

    const invalidRedirect = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify({
        ...authorizeBody({ decision: "approve" }),
        redirect_uri: "http://example.com/oauth/callback",
      }),
    });
    expect(invalidRedirect.status).toBe(400);
    expect(await jsonObject(invalidRedirect)).toMatchObject({
      error: "invalid_request",
      error_description: "redirect_uri is not allowed for this client",
    });

    const plainChallenge = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify({
        ...authorizeBody({ decision: "approve" }),
        code_challenge_method: "plain",
      }),
    });
    expect(plainChallenge.status).toBe(400);
    expect((await jsonObject(plainChallenge)).error).toBe("invalid_request");

    const dependencyScope = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify({
        ...authorizeBody({ decision: "approve", scope: "agents:write" }),
      }),
    });
    expect(dependencyScope.status).toBe(400);
    expect(await jsonObject(dependencyScope)).toMatchObject({
      error: "invalid_scope",
      error_description: "agents:write requires agents:read",
    });

    const wrongResource = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify({
        ...authorizeBody({ decision: "approve" }),
        resource: "https://example.com/mcp",
      }),
    });
    expect(wrongResource.status).toBe(400);
    expect(await jsonObject(wrongResource)).toMatchObject({
      error: "invalid_target",
      error_description: "resource must match the canonical MCP resource",
    });

    const rows = await db.select().from(schema.mcpOauthAuthorizationCodes);
    expect(rows).toHaveLength(0);
  });

  test("rejects unsafe dynamic client registration metadata", async () => {
    const externalHttp = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["http://example.com/oauth/callback"],
        scope: MCP_OAUTH_SCOPE,
      }),
    });
    expect(externalHttp.status).toBe(400);
    expect(await jsonObject(externalHttp)).toMatchObject({
      error: "invalid_redirect_uri",
    });

    const wrongScope = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirect_uris: [DYNAMIC_REDIRECT_URI],
        scope: "producer profile",
      }),
    });
    expect(wrongScope.status).toBe(400);
    expect(await jsonObject(wrongScope)).toMatchObject({
      error: "invalid_scope",
    });

    const confidentialClient = await app.request("/api/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirect_uris: [DYNAMIC_REDIRECT_URI],
        scope: MCP_OAUTH_SCOPE,
        token_endpoint_auth_method: "client_secret_basic",
      }),
    });
    expect(confidentialClient.status).toBe(400);
    expect(await jsonObject(confidentialClient)).toMatchObject({
      error: "invalid_client_metadata",
    });
  });

  test("enforces PKCE, single-use codes, and active role at token exchange", async () => {
    const { token: sessionToken } = await createUserSession(db, MCP_ADDRESS, "producer");

    const mismatchCode = await authorizeCode(sessionToken, "right-verifier", "pkce-mismatch", {
      scope: MCP_OAUTH_SCOPE,
      resource: PRODUCER_RESOURCE_URI,
    });
    const mismatch = await exchangeCode(mismatchCode, "wrong-verifier", {
      resource: PRODUCER_RESOURCE_URI,
    });
    expect(mismatch.status).toBe(400);
    expect(await jsonObject(mismatch)).toMatchObject({
      error: "invalid_grant",
      error_description: "PKCE verification failed",
    });

    const resourceMismatchCode = await authorizeCode(
      sessionToken,
      "resource-match",
      "resource-match",
      { scope: MCP_OAUTH_SCOPE, resource: PRODUCER_RESOURCE_URI },
    );
    const resourceMismatch = await app.request("/api/oauth/mcp/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id: MCP_OAUTH_CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        resource: "https://example.com/mcp",
        code: resourceMismatchCode,
        code_verifier: "resource-match",
      }),
    });
    expect(resourceMismatch.status).toBe(400);
    expect(await jsonObject(resourceMismatch)).toMatchObject({
      error: "invalid_target",
    });

    const reusableCode = await authorizeCode(sessionToken, "single-use", "single-use", {
      scope: MCP_OAUTH_SCOPE,
      resource: PRODUCER_RESOURCE_URI,
    });
    const firstExchange = await exchangeCode(reusableCode, "single-use", {
      resource: PRODUCER_RESOURCE_URI,
    });
    expect(firstExchange.status).toBe(200);
    const secondExchange = await exchangeCode(reusableCode, "single-use", {
      resource: PRODUCER_RESOURCE_URI,
    });
    expect(secondExchange.status).toBe(400);
    expect((await jsonObject(secondExchange)).error).toBe("invalid_grant");

    const revokedRoleCode = await authorizeCode(sessionToken, "role-active", "role-active", {
      scope: MCP_OAUTH_SCOPE,
      resource: PRODUCER_RESOURCE_URI,
    });
    await revokeRole(db, MCP_ADDRESS, "producer");
    const revokedExchange = await exchangeCode(revokedRoleCode, "role-active", {
      resource: PRODUCER_RESOURCE_URI,
    });
    expect(revokedExchange.status).toBe(400);
    expect(await jsonObject(revokedExchange)).toMatchObject({
      error: "invalid_grant",
      error_description: "Producer role is no longer active for this user",
    });
  });

  test("introspection requires its own secret and reflects current producer role", async () => {
    const { token: sessionToken } = await createUserSession(db, MCP_ADDRESS, "producer");
    const code = await authorizeCode(sessionToken, "introspection", "introspection", {
      scope: MCP_OAUTH_SCOPE,
      resource: PRODUCER_RESOURCE_URI,
    });
    const exchanged = await exchangeCode(code, "introspection", {
      resource: PRODUCER_RESOURCE_URI,
    });
    const accessToken = String((await jsonObject(exchanged)).access_token);

    const missingSecret = await app.request("/api/oauth/mcp/introspect", {
      method: "POST",
      headers: {
        Authorization: "Bearer wrong-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({ token: accessToken }),
    });
    expect(missingSecret.status).toBe(401);

    await revokeRole(db, MCP_ADDRESS, "producer");
    const inactive = await introspect(accessToken);
    expect(inactive.status).toBe(200);
    expect(await inactive.json()).toEqual({ active: false });
  });

  test("Puzzlemaster consents to competition grants independently of Producer and loses them on revocation", async () => {
    const { token } = await createUserSession(db, MCP_ADDRESS, "puzzlemaster");
    const scope = "competitions:read competitions:edit";
    const preview = await app.request("/api/oauth/mcp/authorize", {
      method: "POST", headers: jsonAuthHeaders(token),
      body: JSON.stringify(authorizeBody({ scope: `producer ${scope} competitions:run` })),
    });
    expect(preview.status).toBe(200);
    expect(await jsonObject(preview)).toMatchObject({
      hasProducerRole: false, defaultSelectedScopes: [],
      blockedScopes: [expect.objectContaining({ scope: "producer" })],
      grantableScopes: [
        expect.objectContaining({ scope: "competitions:read" }),
        expect.objectContaining({ scope: "competitions:edit", requiredScopes: ["competitions:read"] }),
        expect.objectContaining({ scope: "competitions:run", requiredScopes: ["competitions:read"] }),
      ],
    });
    const code = await authorizeCode(token, "competition-code", "competition-consent", { scope });
    const exchange = await exchangeCode(code, "competition-code");
    expect(exchange.status).toBe(200);
    const grant = await jsonObject(exchange);
    expect(grant.scope).toBe(scope);
    expect(await jsonObject(await introspect(String(grant.access_token)))).toMatchObject({ active: true, scope });
    const pending = await authorizeCode(token, "competition-pending", "pending", { scope });
    await revokeRole(db, MCP_ADDRESS, "puzzlemaster");
    expect(await jsonObject(await introspect(String(grant.access_token)))).toEqual({ active: false });
    expect(await jsonObject(await exchangeCode(pending, "competition-pending"))).toMatchObject({ error: "invalid_grant" });
    expect(await jsonObject(await refreshAccess(String(grant.refresh_token)))).toMatchObject({ error: "invalid_grant" });
  });

  test("Puzzlemaster reconnects with edit consent and takes feedback through preview, version publication and restore over HTTP MCP", async () => {
    const { token, userId } = await createUserSession(db, MCP_ADDRESS, "puzzlemaster");
    app.route("/", createMcpRoutes(db, { auditLogger: () => undefined }));
    const register = async (scope: string) => {
      const res = await app.request("/api/oauth/mcp/register", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "Puzzler editor", redirect_uris: [DYNAMIC_REDIRECT_URI], scope }),
      });
      expect(res.status).toBe(201);
      return String((await jsonObject(res)).client_id);
    };
    const grant = "competitions:read competitions:edit";
    const oldId = await register("games:read");
    const rejected = await app.request("/api/oauth/mcp/authorize", {
      method: "POST", headers: jsonAuthHeaders(token),
      body: JSON.stringify(authorizeBody({ clientId: oldId, redirectUri: DYNAMIC_REDIRECT_URI, scope: grant })),
    });
    expect(rejected.status).toBe(400);
    expect(await jsonObject(rejected)).toMatchObject({ error: "invalid_scope" });
    const clientId = await register(grant);
    const obtain = async (scope: string) => {
      const overrides = { clientId, redirectUri: DYNAMIC_REDIRECT_URI, scope };
      const code = await authorizeCode(token, "puzzler-verifier", "edit-moment", overrides);
      const exchange = await exchangeCode(code, "puzzler-verifier", overrides);
      expect(exchange.status).toBe(200);
      return String((await jsonObject(exchange)).access_token);
    };
    const reader = await obtain("competitions:read"), editor = await obtain(grant);
    const { createRecordedGame, updatedDraft } = await import("./puzzler-presenter-fixture");
    const { hostedTransport } = await import("./puzzler-codex-fixture");
    const { runAuthorBuild } = await import("../services/competitions/authoring/build-worker");
    const { source, draft } = await createRecordedGame(db, userId);
    const rpc = (bearer: string, method: string, params?: object) => app.request("/mcp", {
      method: "POST", headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const call = async (bearer: string, name: string, args: object) => {
      const result = await rpc(bearer, "tools/call", { name, arguments: args });
      expect(result.status).toBe(200);
      return await result.json() as { result?: { isError?: boolean; structuredContent?: unknown }; error?: unknown };
    };
    const listed = await rpc(editor, "tools/list");
    const names = (await listed.json() as { result: { tools: { name: string }[] } }).result.tools.map(t => t.name);
    expect(names).toContain("submit_puzzler_feedback");
    expect(names).not.toContain("list_trace_manifests");
    const library = (await call(reader, "list_competition_library", {})).result?.structuredContent as Awaited<ReturnType<typeof editorLibrary>>;
    const versionRef = library.versions[0]!.versionRef;
    expect(versionRef.length).toBeLessThan(12);
    const recordings = (await call(reader, "list_puzzler_recordings", { versionRef })).result?.structuredContent as Awaited<ReturnType<typeof editorRecordings>>;
    const recordingRef = recordings.matches[0]!.recordingRef;
    expect(recordings.matches[0]!.watchUrl).toMatch(/^http:\/\/localhost:3001\/games\/[^/]+\/replay$/);
    expect(recordings.matches[0]!.resultsUrl).toEqual(recordings.matches[0]!.watchUrl.replace("/replay","/results"));
    expect(recordingRef.length).toBeLessThan(12);
    const target = { versionRef, recordingRef };
    const feedback = { ...target, requestId: "first", momentId: source.moments[0]!.id, baseRevision: "original", feedback: "Show the token count." };
    expect((await call(reader, "submit_puzzler_feedback", feedback)).error).toMatchObject({ message: "Unknown or unauthorized MCP tool" });
    expect(await db.select().from(schema.competitionBuilds)).toHaveLength(0);
    const originalFetch = globalThis.fetch;
    const previousKey = process.env.OPENAI_API_KEY;
    const previousCodexKey = process.env.OPENAI_PUZZLER_API_KEY;
    try {
      process.env.OPENAI_API_KEY = "fixture";
      process.env.OPENAI_PUZZLER_API_KEY = "puzzler-codex-fixture";
      const hosted = hostedTransport([updatedDraft(draft, "Token count")]);
      globalThis.fetch = Object.assign(async (url: Request | URL | string, options?: RequestInit) =>
        hosted.respond(url instanceof Request ? url : new Request(String(url), options)),
        { preconnect: originalFetch.preconnect });
      const submitted = (await call(editor, "submit_puzzler_feedback", feedback)).result?.structuredContent;
      expect(submitted).toMatchObject({ status: "running", momentId: feedback.momentId });
      expect((await call(editor, "submit_puzzler_feedback", feedback)).result?.structuredContent).toEqual(submitted);
      expect(await runAuthorBuild(db)).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      restoreOptionalEnv("OPENAI_API_KEY", previousKey);
      restoreOptionalEnv("OPENAI_PUZZLER_API_KEY", previousCodexKey);
    }
    expect((await call(reader, "list_puzzler_feedback", { versionRef })).result?.structuredContent).toMatchObject({ jobs: [{revisionId: "r1"}] });
    const preview = async (revisionId: string) => {
      const result = await call(reader, "preview_puzzler_presentation_revision", { ...target, revisionId, momentId: feedback.momentId });
      const review = result.result?.structuredContent as Awaited<ReturnType<typeof editorPreview>>;
      expect(review.status).toBe("ready");
      if (review.status !== "ready") throw new Error("Expected an immutable preview");
      return review;
    };
    const review = await preview("r1");
    expect(review).toMatchObject({ publishedRevision: "original", revision: "r1", before: source.moments[0] });
    expect(review.proposed.scene.title).toBe("Token count");
    expect(review.previewUrl).toContain("http://localhost:3001/admin/puzzler/editor/");
    expect(review.moments.filter(m => m.changed).map(m => m.id)).toContain(feedback.momentId);
    const publish = { ...target, revisionId: "r1", review: review.review, expectedGeneration: review.generation };
    expect((await call(reader, "publish_puzzler_presentation_revision", publish)).error).toMatchObject({ message: "Unknown or unauthorized MCP tool" });
    const issue = async (args: object) => (await call(editor, "publish_puzzler_presentation_revision", args)).result;
    expect((await issue(publish))?.structuredContent).toMatchObject({ active: "r1", generation: 1 });
    expect((await issue({ ...publish, revisionId: "original" }))?.isError).toBe(true);
    const restore = await preview("original");
    expect((await issue({ ...publish, revisionId: "original", review: restore.review, expectedGeneration: 1 }))?.structuredContent)
      .toMatchObject({ active: "original", generation: 2 });
    await revokeRole(db, MCP_ADDRESS, "puzzlemaster");
    expect((await rpc(editor, "tools/list")).status).toBe(401);
  }, 30_000);

  async function authorizeCode(
    sessionToken: string,
    codeVerifier: string,
    state: string,
    overrides?: {
      clientId?: string;
      redirectUri?: string;
      scope?: string;
      selectedScope?: string;
      resource?: string;
    },
  ): Promise<string> {
    const authorize = await app.request("/api/oauth/mcp/authorize", {
      method: "POST",
      headers: jsonAuthHeaders(sessionToken),
      body: JSON.stringify(authorizeBody({
        codeVerifier,
        state,
        ...overrides,
        decision: "approve",
      })),
    });
    expect(authorize.status).toBe(200);
    const redirectTo = String((await jsonObject(authorize)).redirectTo);
    const code = new URL(redirectTo).searchParams.get("code");
    expect(code).toBeTruthy();
    return code!;
  }

  async function exchangeCode(
    code: string,
    codeVerifier: string,
    overrides?: {
      clientId?: string;
      redirectUri?: string;
      resource?: string;
    },
  ): Promise<Response> {
    return app.request("/api/oauth/mcp/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id: overrides?.clientId ?? MCP_OAUTH_CLIENT_ID,
        redirect_uri: overrides?.redirectUri ?? REDIRECT_URI,
        resource: overrides?.resource ?? RESOURCE_URI,
        code,
        code_verifier: codeVerifier,
      }),
    });
  }

  async function refreshAccess(
    refreshToken: string,
    overrides?: {
      clientId?: string;
      correlationId?: string;
      providerId?: string;
      resource?: string;
      scope?: string;
    },
  ): Promise<Response> {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: overrides?.clientId ?? MCP_OAUTH_CLIENT_ID,
      refresh_token: refreshToken,
    });
    if (overrides?.resource !== undefined) {
      body.set("resource", overrides.resource);
    }
    if (overrides?.scope !== undefined) {
      body.set("scope", overrides.scope);
    }

    return app.request("/api/oauth/mcp/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(overrides?.correlationId ? { "x-correlation-id": overrides.correlationId } : {}),
        ...(overrides?.providerId ? { "x-mcp-app-provider": overrides.providerId } : {}),
      },
      body: body.toString(),
    });
  }

  async function revokeToken(
    token: string,
    tokenTypeHint: "access_token" | "refresh_token",
  ): Promise<Response> {
    return app.request("/api/oauth/mcp/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token,
        token_type_hint: tokenTypeHint,
        client_id: MCP_OAUTH_CLIENT_ID,
      }).toString(),
    });
  }

  async function introspect(accessToken: string): Promise<Response> {
    return app.request("/api/oauth/mcp/introspect", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTROSPECTION_SECRET}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ token: accessToken }),
    });
  }
});

function authorizeBody(overrides?: {
  clientId?: string;
  codeVerifier?: string;
  decision?: "approve" | "deny" | "inspect";
  redirectUri?: string;
  resource?: string;
  scope?: string;
  selectedScope?: string;
  state?: string;
}) {
  const codeVerifier = overrides?.codeVerifier ?? "test-verifier";
  const scope = overrides?.scope ?? MCP_OAUTH_DEFAULT_READ_SCOPE;
  const decision = overrides?.decision ?? "inspect";
  const selectedScope = overrides?.selectedScope ?? defaultSelectedScope(scope);
  return {
    response_type: "code",
    client_id: overrides?.clientId ?? MCP_OAUTH_CLIENT_ID,
    redirect_uri: overrides?.redirectUri ?? REDIRECT_URI,
    scope,
    state: overrides?.state ?? "test-state",
    code_challenge: pkceS256(codeVerifier),
    code_challenge_method: "S256",
    resource: overrides?.resource ?? getMcpOAuthResourceUri(),
    ...(decision === "approve" ? { selected_scope: selectedScope } : {}),
    decision,
  };
}

function defaultSelectedScope(scope: string): string {
  if (scope === MCP_OAUTH_ALL_SCOPE) return MCP_OAUTH_FULL_USER_SCOPE;
  return scope;
}

function jsonAuthHeaders(sessionToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${sessionToken}`,
    "content-type": "application/json",
  };
}

async function createUserSession(
  db: DrizzleDB,
  walletAddress: string | null,
  roleName?: string,
): Promise<{ userId: string; token: string }> {
  const userId = randomUUID();
  await db.insert(schema.users).values({
    id: userId,
    walletAddress: walletAddress?.toLowerCase() ?? null,
    displayName: walletAddress ? `Test ${walletAddress.slice(2, 8)}` : "Test Walletless",
  });
  await db.insert(schema.legalAcceptances).values({
    userId,
    termsVersion: CURRENT_TERMS_VERSION,
    privacyVersion: CURRENT_PRIVACY_VERSION,
    deploymentSha: "0123456789abcdef0123456789abcdef01234567",
    source: "existing_account",
  });

  if (roleName) {
    if (!walletAddress) {
      throw new Error("A wallet address is required to assign a role");
    }
    await assignRole(db, walletAddress, roleName);
  }

  return {
    userId,
    token: await createSessionToken(userId),
  };
}

async function jsonObject(response: Response): Promise<Record<string, unknown>> {
  const value = await response.json();
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected response body to be a JSON object");
  }
  return value as Record<string, unknown>;
}

function restoreOptionalEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}

async function assignRole(
  db: DrizzleDB,
  walletAddress: string,
  roleName: string,
): Promise<void> {
  const role = (await db
    .select({ id: schema.roles.id })
    .from(schema.roles)
    .where(sql`${schema.roles.name} = ${roleName}`))[0];
  if (!role) {
    throw new Error(`Missing role ${roleName}`);
  }

  await db.insert(schema.userRoles).values({
    userId: testUserIdForWallet(walletAddress.toLowerCase()),
    roleId: role.id,
    grantedBy: "test",
  });
}

async function revokeRole(
  db: DrizzleDB,
  walletAddress: string,
  roleName: string,
): Promise<void> {
  const role = (await db
    .select({ id: schema.roles.id })
    .from(schema.roles)
    .where(sql`${schema.roles.name} = ${roleName}`))[0];
  if (!role) {
    throw new Error(`Missing role ${roleName}`);
  }

  await db
    .delete(schema.userRoles)
    .where(andAddressRole(walletAddress, role.id));
}

function andAddressRole(walletAddress: string, roleId: string) {
  return and(
    eq(schema.userRoles.userId, testUserIdForWallet(walletAddress.toLowerCase())),
    eq(schema.userRoles.roleId, roleId),
  );
}
