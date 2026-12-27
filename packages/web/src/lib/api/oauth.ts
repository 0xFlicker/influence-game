import { apiFetch } from "./transport";

export interface McpOAuthAuthorizeRequest {
  response_type: "code";
  client_id: string;
  redirect_uri: string;
  resource?: string;
  scope: string;
  state: string;
  code_challenge: string;
  code_challenge_method: "S256";
}

export type McpOAuthDecision = "inspect" | "approve" | "deny" | "cancel";
export type McpOAuthScope =
  | "agents:read"
  | "agents:write"
  | "games:read"
  | "games:resume"
  | "producer"
  | "moderation:read"
  | "moderation:write"
  | "assets:manage";

export interface McpOAuthScopePreview {
  scope: McpOAuthScope;
  label: string;
  description: string;
  group: "agents" | "games" | "competitions" | "developer" | "moderation" | "assets";
  requiredScopes: McpOAuthScope[];
}

export interface McpOAuthBlockedScopePreview extends McpOAuthScopePreview {
  reason: string;
}

export interface McpOAuthAuthorizePreview {
  clientId: string;
  redirectUri: string;
  resource: string;
  scope: string;
  requestedScopes: McpOAuthScopePreview[];
  grantableScopes: McpOAuthScopePreview[];
  blockedScopes: McpOAuthBlockedScopePreview[];
  defaultSelectedScopes: McpOAuthScope[];
  selectedScopes: McpOAuthScope[];
  authProfile?: "subject" | "producer";
  hasProducerRole: boolean;
  expiresIn: number;
  walletAddress: string | null;
}

export interface McpOAuthAuthorizeRedirect {
  redirectTo: string;
  expiresIn?: number;
}

export type McpOAuthAuthorizeResponse = McpOAuthAuthorizePreview | McpOAuthAuthorizeRedirect;

export async function authorizeMcpOAuth(
  request: McpOAuthAuthorizeRequest,
  decision: McpOAuthDecision,
  selectedScopes?: string[],
  options?: { signal?: AbortSignal },
): Promise<McpOAuthAuthorizeResponse> {
  return apiFetch("/api/oauth/mcp/authorize", {
    method: "POST",
    signal: options?.signal,
    retryOnDatabaseWaking: decision === "inspect",
    body: JSON.stringify({
      ...request,
      decision,
      ...(selectedScopes ? { selected_scope: selectedScopes.join(" ") } : {}),
    }),
  });
}
