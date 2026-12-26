import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MCP_OAUTH_CLIENT_ID,
  MCP_OAUTH_SCOPE,
  buildMcpOAuthAuthorizeBody,
  describeMcpOAuthClient,
  parseMcpOAuthSearchParams,
  summarizeRequestedMcpScopes,
} from "../lib/mcp-oauth";

const authorizeClientSource = readFileSync(
  join(import.meta.dir, "../app/oauth/mcp/authorize/authorize-client.tsx"),
  "utf8",
);
const authorizeStylesSource = readFileSync(
  join(import.meta.dir, "../app/oauth/mcp/authorize/authorize.module.css"),
  "utf8",
);
const cliSessionClientSource = readFileSync(
  join(import.meta.dir, "../app/auth/cli/cli-session-client.tsx"),
  "utf8",
);
const authWrapperSource = readFileSync(
  join(import.meta.dir, "../components/authentication-wrapper.tsx"),
  "utf8",
);
const authRouteSource = readFileSync(
  join(import.meta.dir, "../components/authentication-route.tsx"),
  "utf8",
);

describe("parseMcpOAuthSearchParams", () => {
  it("parses a complete authorization-code request", () => {
    const result = parseMcpOAuthSearchParams(new URLSearchParams({
      response_type: "code",
      client_id: MCP_OAUTH_CLIENT_ID,
      redirect_uri: "http://127.0.0.1:34567/oauth/callback",
      resource: "http://127.0.0.1:3000/mcp",
      scope: MCP_OAUTH_SCOPE,
      state: "state-123",
      code_challenge: "challenge-123",
      code_challenge_method: "S256",
    }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.request).toEqual({
      response_type: "code",
      client_id: MCP_OAUTH_CLIENT_ID,
      redirect_uri: "http://127.0.0.1:34567/oauth/callback",
      resource: "http://127.0.0.1:3000/mcp",
      scope: MCP_OAUTH_SCOPE,
      state: "state-123",
      code_challenge: "challenge-123",
      code_challenge_method: "S256",
    });
  });

  it("reports missing required parameters", () => {
    const result = parseMcpOAuthSearchParams(new URLSearchParams({
      response_type: "code",
      client_id: MCP_OAUTH_CLIENT_ID,
    }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.missing).toEqual([
      "redirect_uri",
      "scope",
      "state",
      "code_challenge",
      "code_challenge_method",
    ]);
  });

  it("accepts Grok authorization requests that omit resource", () => {
    const result = parseMcpOAuthSearchParams(new URLSearchParams({
      response_type: "code",
      client_id: "influence-game-mcp-client-e441f9a7-12ce-4362-9891-ceda274ffe17",
      redirect_uri: "https://grok.com/connectors-oauth-exchange-code/",
      scope: MCP_OAUTH_SCOPE,
      state: "state-123",
      code_challenge: "challenge-123",
      code_challenge_method: "S256",
    }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.request).toEqual({
      response_type: "code",
      client_id: "influence-game-mcp-client-e441f9a7-12ce-4362-9891-ceda274ffe17",
      redirect_uri: "https://grok.com/connectors-oauth-exchange-code/",
      scope: MCP_OAUTH_SCOPE,
      state: "state-123",
      code_challenge: "challenge-123",
      code_challenge_method: "S256",
    });
  });

  it("rejects non-S256 requests before contacting the API", () => {
    const result = parseMcpOAuthSearchParams(new URLSearchParams({
      response_type: "code",
      client_id: MCP_OAUTH_CLIENT_ID,
      redirect_uri: "http://127.0.0.1:34567/oauth/callback",
      resource: "http://127.0.0.1:3000/mcp",
      scope: MCP_OAUTH_SCOPE,
      state: "state-123",
      code_challenge: "challenge-123",
      code_challenge_method: "plain",
    }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toBe("The OAuth request must use PKCE S256.");
  });
});

describe("buildMcpOAuthAuthorizeBody", () => {
  it("preserves the OAuth request while adding the user's decision", () => {
    const parsed = parseMcpOAuthSearchParams(new URLSearchParams({
      response_type: "code",
      client_id: MCP_OAUTH_CLIENT_ID,
      redirect_uri: "http://127.0.0.1:34567/oauth/callback",
      resource: "http://127.0.0.1:3000/mcp",
      scope: MCP_OAUTH_SCOPE,
      state: "state-123",
      code_challenge: "challenge-123",
      code_challenge_method: "S256",
    }));

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(buildMcpOAuthAuthorizeBody(parsed.request, "approve")).toMatchObject({
      ...parsed.request,
      decision: "approve",
    });
  });
});

describe("MCP OAuth authentication boundary", () => {
  it("uses the Influence session and keeps managed authentication inline", () => {
    expect(authorizeClientSource).toContain('import { useAuth } from "@/hooks/use-auth"');
    expect(authorizeClientSource).not.toContain("usePrivy");
    expect(authorizeClientSource).not.toContain("useE2EAuth");
    expect(authorizeClientSource).toContain("<AuthenticationWrapper");
    expect(authorizeClientSource).toContain('presentation="inline"');
  });

  it("retains the parsed request in the mounted authorization client", () => {
    expect(authorizeClientSource).toContain(
      'authorizeMcpOAuth(parsed.request, "inspect", undefined, { signal: controller.signal })',
    );
    expect(authorizeClientSource).toContain(
      "submitDecision(parsed.request, decision, selectedScopes)",
    );
    expect(authorizeClientSource).not.toContain("router.push");
    expect(authorizeClientSource).not.toContain("router.replace");
  });

  it("shares the OAuth theme custom property scope with the CLI authorization surface", () => {
    expect(authorizeStylesSource).toMatch(/\.theme,\s*\.shell\s*\{[\s\S]*--gold-ink:[\s\S]*--ink:[\s\S]*--line-strong:/);
    expect(cliSessionClientSource).toContain("styles.theme");
  });

  it("removes wallet labels and copy from OAuth authorization and login screens", () => {
    expect(authorizeClientSource).not.toContain("No wallet");
    expect(authorizeClientSource).not.toMatch(/>Wallet</);
    expect(authorizeClientSource).toContain("resolveHouseAccountDisplay");
    expect(authWrapperSource).not.toMatch(/Privy email or wallet/i);
    expect(authRouteSource).not.toMatch(/Privy email or wallet/i);
    expect(authRouteSource).not.toMatch(/or your wallet/i);
  });
});

describe("MCP OAuth display helpers", () => {
  it("classifies hosted AI assistants and local loopback clients for display only", () => {
    expect(describeMcpOAuthClient({
      client_id: "c1",
      redirect_uri: "https://chatgpt.com/connector/oauth/_syG1DzKsjXV",
    })).toEqual({ name: "ChatGPT", kind: "hosted", hostLabel: "chatgpt.com" });

    expect(describeMcpOAuthClient({
      client_id: "c2",
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    })).toEqual({ name: "Claude", kind: "hosted", hostLabel: "claude.ai" });

    expect(describeMcpOAuthClient({
      client_id: "c3",
      redirect_uri: "https://grok.com/connectors-oauth-exchange-code/",
    })).toEqual({ name: "Grok", kind: "hosted", hostLabel: "grok.com" });

    expect(describeMcpOAuthClient({
      client_id: "c4",
      redirect_uri: "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-abcdef0123456789",
    })).toEqual({
      name: "Gemini",
      kind: "hosted",
      hostLabel: "oauth-redirect.googleusercontent.com",
    });

    expect(describeMcpOAuthClient({
      client_id: "c5",
      redirect_uri: "https://antigravity.google/oauth-callback",
    })).toEqual({ name: "Antigravity", kind: "hosted", hostLabel: "antigravity.google" });

    expect(describeMcpOAuthClient({
      client_id: MCP_OAUTH_CLIENT_ID,
      redirect_uri: "http://127.0.0.1:34567/oauth/callback",
    })).toEqual({ name: "Local MCP Client", kind: "local", hostLabel: "127.0.0.1:34567" });

    expect(describeMcpOAuthClient({
      client_id: "custom-client",
      redirect_uri: "not-a-url",
    })).toEqual({ name: "AI Assistant", kind: "hosted", hostLabel: "custom-client" });
  });

  it("summarizes requested scopes cleanly for signed-out onboarding", () => {
    const standard = summarizeRequestedMcpScopes("agents:read agents:write games:read");
    expect(standard.map((item) => item.id)).toEqual(["agents", "games"]);
    expect(standard[0]?.label).toContain("read & manage");

    const privileged = summarizeRequestedMcpScopes("agents:read producer moderation:read competitions:run assets:manage");
    expect(privileged.map((item) => item.id)).toEqual([
      "agents",
      "producer",
      "moderation",
      "competitions",
      "assets",
    ]);
    expect(privileged.filter((item) => item.privileged).map((item) => item.id)).toEqual([
      "producer",
      "moderation",
      "competitions",
      "assets",
    ]);

    const resumeOnly = summarizeRequestedMcpScopes("games:read games:resume");
    expect(resumeOnly.map((item) => item.id)).toEqual(["games", "retrospective_resume"]);
    expect(resumeOnly[1]?.label).toBe("Resume game retrospectives");
    expect(resumeOnly[1]?.detail).toContain("model charges");
    expect(resumeOnly[1]?.privileged).toBe(true);
  });
});
