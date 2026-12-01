import { createHash } from "node:crypto";
import type { McpAppProviderId } from "./provider-profiles.js";

export type McpOAuthRedirectMatchSource =
  | "loopback"
  | "legacy_env"
  | "provider_config"
  | "dynamic_https"
  | "invalid_syntax"
  | "rejected";

export interface McpOAuthProviderRedirectRule {
  providerId: McpAppProviderId;
  redirectUri: string;
}

export interface McpOAuthRedirectAuditDetail {
  protocol?: string;
  host?: string;
  path?: string;
  hasQuery?: boolean;
  uriHash: string;
  providerId?: McpAppProviderId;
  matchSource: McpOAuthRedirectMatchSource;
}

export const MCP_OAUTH_PROVIDER_REDIRECT_URIS: McpOAuthProviderRedirectRule[] = [
  {
    providerId: "antigravity",
    redirectUri: "https://antigravity.google/oauth-callback",
  },
  {
    providerId: "meta",
    redirectUri: "https://agent.meta.ai/api/hatch/oauth/callback",
  },
  {
    providerId: "chatgpt",
    redirectUri: "https://chatgpt.com/connector_platform_oauth_redirect",
  },
  {
    providerId: "chatgpt",
    redirectUri: "https://chatgpt.com/connector/oauth/_syG1DzKsjXV",
  },
  {
    providerId: "chatgpt",
    redirectUri: "https://chatgpt.com/connector/oauth/SvtDqU1r6I17",
  },
  {
    providerId: "claude",
    redirectUri: "https://claude.ai/api/mcp/auth_callback",
  },
  {
    providerId: "grok",
    redirectUri: "https://grok.com/connectors-oauth-exchange-code/",
  },
];

export const MCP_OAUTH_GEMINI_REDIRECT_HOSTS = [
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
] as const;

const GEMINI_REDIRECT_HOST_SET = new Set<string>(MCP_OAUTH_GEMINI_REDIRECT_HOSTS);

/**
 * Gemini Connected Apps registers six per-user custom MCP callback URLs across
 * Google's OAuth redirect relay hosts (both `/r/` web redirect and `/a/` App
 * Flip redirect paths):
 * `https://oauth-redirect{,-sandbox,-test}.googleusercontent.com/{r,a}/user_bound_custom-mcp-<hex>`.
 *
 * We intentionally do NOT allow generic `/{r,a}/*`, because third-party Google
 * Cloud / Account Linking projects also share `oauth-redirect.googleusercontent.com/{r,a}/<project-id>`.
 * Normal GCP project IDs forbid underscores and are capped at 30 chars, so
 * requiring the exact `user_bound_custom-mcp-` prefix plus a 16-64 lowercase
 * hex suffix scopes trust to Gemini's internal custom-MCP namespace.
 */
const GEMINI_USER_BOUND_MCP_PATH_PATTERN =
  /^\/[ra]\/user_bound_custom-mcp-[0-9a-f]{16,64}$/;

export function isGeminiUserBoundMcpRedirectUri(redirectUri: string): boolean {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === "" &&
    GEMINI_REDIRECT_HOST_SET.has(url.hostname) &&
    GEMINI_USER_BOUND_MCP_PATH_PATTERN.test(url.pathname) &&
    url.toString() === redirectUri
  );
}

export function providerRedirectRuleForUri(
  redirectUri: string,
): McpOAuthProviderRedirectRule | undefined {
  const exact = MCP_OAUTH_PROVIDER_REDIRECT_URIS.find((rule) =>
    rule.redirectUri === redirectUri
  );
  if (exact) return exact;
  if (isGeminiUserBoundMcpRedirectUri(redirectUri)) {
    return {
      providerId: "gemini",
      redirectUri,
    };
  }
  return undefined;
}

export function providerIdForRedirectUrl(url: URL): McpAppProviderId | undefined {
  const exact = providerRedirectRuleForUri(url.toString());
  if (exact) return exact.providerId;

  const hostname = url.hostname.toLowerCase();
  if (hostname === "claude.ai" || hostname.endsWith(".claude.ai")) return "claude";
  if (
    hostname === "chatgpt.com" ||
    hostname.endsWith(".chatgpt.com") ||
    hostname === "openai.com" ||
    hostname.endsWith(".openai.com")
  ) {
    return "chatgpt";
  }
  if (
    hostname === "grok.com" ||
    hostname.endsWith(".grok.com") ||
    hostname === "x.ai" ||
    hostname.endsWith(".x.ai")
  ) {
    return "grok";
  }
  if (GEMINI_REDIRECT_HOST_SET.has(hostname)) {
    return "gemini";
  }
  if (
    hostname === "antigravity.google" ||
    hostname.endsWith(".antigravity.google")
  ) {
    return "antigravity";
  }
  return undefined;
}

export function hashRedirectUri(redirectUri: string): string {
  return `sha256:${createHash("sha256").update(redirectUri).digest("hex")}`;
}

export function createRedirectAuditDetail(
  redirectUri: string,
  matchSource: McpOAuthRedirectMatchSource,
): McpOAuthRedirectAuditDetail {
  try {
    const url = new URL(redirectUri);
    return {
      protocol: url.protocol.replace(/:$/, ""),
      host: url.hostname,
      path: url.pathname,
      hasQuery: url.search.length > 0,
      uriHash: hashRedirectUri(redirectUri),
      providerId: providerIdForRedirectUrl(url),
      matchSource,
    };
  } catch {
    return {
      uriHash: hashRedirectUri(redirectUri),
      matchSource: "invalid_syntax",
    };
  }
}
