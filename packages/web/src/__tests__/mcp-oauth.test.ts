import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MCP_OAUTH_CLIENT_ID,
  MCP_OAUTH_SCOPE,
  buildMcpOAuthAuthorizeBody,
  parseMcpOAuthSearchParams,
} from "../lib/mcp-oauth";

const authorizeClientSource = readFileSync(
  join(import.meta.dir, "../app/oauth/mcp/authorize/authorize-client.tsx"),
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
});
