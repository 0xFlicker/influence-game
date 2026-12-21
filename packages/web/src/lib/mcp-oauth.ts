export const MCP_OAUTH_CLIENT_ID = "influence-game-mcp-local";
export const MCP_OAUTH_SCOPES = [
  "agents:read",
  "agents:write",
  "games:read",
  "producer",
  "producer:edit",
  "producer:render",
  "producer:routing",
  "producer:media",
  "games:resume",
  "moderation:read",
  "moderation:write",
  "assets:manage",
  "competitions:read",
  "competitions:edit",
  "competitions:run",
] as const;
export const MCP_OAUTH_DEFAULT_SCOPE = "agents:read games:read";
export const MCP_OAUTH_SCOPE = MCP_OAUTH_DEFAULT_SCOPE;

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

export type McpOAuthParseResult =
  | { ok: true; request: McpOAuthAuthorizeRequest }
  | { ok: false; missing: string[]; message: string };

const REQUIRED_QUERY_PARAMS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "scope",
  "state",
  "code_challenge",
  "code_challenge_method",
] as const;

export function parseMcpOAuthSearchParams(
  params: URLSearchParams,
): McpOAuthParseResult {
  const resource = params.get("resource")?.trim();
  const values = Object.fromEntries(
    REQUIRED_QUERY_PARAMS.map((key) => [key, params.get(key)?.trim() ?? ""]),
  ) as Record<(typeof REQUIRED_QUERY_PARAMS)[number], string>;

  const missing = REQUIRED_QUERY_PARAMS.filter((key) => values[key].length === 0);
  if (missing.length > 0) {
    return {
      ok: false,
      missing,
      message: "The OAuth request is missing required parameters.",
    };
  }

  if (values.response_type !== "code") {
    return {
      ok: false,
      missing: [],
      message: "The OAuth request must use response_type=code.",
    };
  }

  if (values.code_challenge_method !== "S256") {
    return {
      ok: false,
      missing: [],
      message: "The OAuth request must use PKCE S256.",
    };
  }

  return {
    ok: true,
    request: {
      response_type: "code",
      client_id: values.client_id,
      redirect_uri: values.redirect_uri,
      ...(resource ? { resource } : {}),
      scope: values.scope,
      state: values.state,
      code_challenge: values.code_challenge,
      code_challenge_method: "S256",
    },
  };
}

export function buildMcpOAuthAuthorizeBody(
  request: McpOAuthAuthorizeRequest,
  decision: McpOAuthDecision,
  selectedScopes?: string[],
): McpOAuthAuthorizeRequest & { decision: McpOAuthDecision; selected_scope?: string } {
  return {
    ...request,
    decision,
    ...(selectedScopes ? { selected_scope: selectedScopes.join(" ") } : {}),
  };
}

export interface McpOAuthClientDisplay {
  name: string;
  kind: "hosted" | "local";
  hostLabel: string;
}

/**
 * Purely informational client display helper for consent and sign-in copy.
 * Never used as an allowlist or authorization check.
 */
export function describeMcpOAuthClient(
  request: Pick<McpOAuthAuthorizeRequest, "client_id" | "redirect_uri">,
): McpOAuthClientDisplay {
  try {
    const url = new URL(request.redirect_uri);
    const host = url.hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "[::1]") {
      return { name: "Local MCP Client", kind: "local", hostLabel: url.host };
    }
    if (host === "chatgpt.com" || host === "chat.openai.com") {
      return { name: "ChatGPT", kind: "hosted", hostLabel: host };
    }
    if (host === "claude.ai") {
      return { name: "Claude", kind: "hosted", hostLabel: host };
    }
    if (host === "grok.com") {
      return { name: "Grok", kind: "hosted", hostLabel: host };
    }
    if (host === "antigravity.google") {
      return { name: "Antigravity", kind: "hosted", hostLabel: host };
    }
    if (/^oauth-redirect(?:-(?:sandbox|test))?\.googleusercontent\.com$/.test(host)) {
      return { name: "Gemini", kind: "hosted", hostLabel: host };
    }
    if (host === "agent.meta.ai") {
      return { name: "Meta AI", kind: "hosted", hostLabel: host };
    }
    return { name: "AI Assistant", kind: "hosted", hostLabel: host || request.client_id };
  } catch {
    return { name: "AI Assistant", kind: "hosted", hostLabel: request.client_id };
  }
}

export interface McpOAuthRequestedCapability {
  id: string;
  label: string;
  detail: string;
  privileged?: boolean;
}

export function summarizeRequestedMcpScopes(
  scopeString: string,
): McpOAuthRequestedCapability[] {
  const scopes = new Set(scopeString.split(/\s+/).filter(Boolean));
  const summary: McpOAuthRequestedCapability[] = [];

  if (scopes.has("agents:write")) {
    summary.push({
      id: "agents",
      label: "Contestants (read & manage)",
      detail: "View your roster, build or update AI characters, and enter eligible games.",
    });
  } else if (scopes.has("agents:read")) {
    summary.push({
      id: "agents",
      label: "Contestants (read)",
      detail: "View your saved AI contestants, profiles, and match history.",
    });
  }

  if (scopes.has("games:read")) {
    summary.push({
      id: "games",
      label: "Games & replays",
      detail: "Explore Influence and Werewolf matches, round facts, and authorized transcripts.",
    });
  }

  if (scopes.has("games:resume")) {
    summary.push({
      id: "retrospective_resume",
      label: "Resume game retrospectives",
      detail:
        "Resume paused postgame retrospectives, which can incur model charges (requires retrospective-resume permission).",
      privileged: true,
    });
  }

  if (
    scopes.has("producer")
    || scopes.has("producer:edit")
    || scopes.has("producer:media")
    || scopes.has("producer:render")
    || scopes.has("producer:routing")
  ) {
    summary.push({
      id: "producer",
      label: "Producer Studio",
      detail: "Studio media, diagnostics, and renders (requires Producer role).",
      privileged: true,
    });
  }

  if (scopes.has("moderation:read") || scopes.has("moderation:write")) {
    summary.push({
      id: "moderation",
      label: "Moderation",
      detail: "Character review queues (requires Moderator role).",
      privileged: true,
    });
  }

  if (
    scopes.has("competitions:read")
    || scopes.has("competitions:edit")
    || scopes.has("competitions:run")
  ) {
    summary.push({
      id: "competitions",
      label: "Puzzler",
      detail: "Competition authoring and playtests (requires Puzzler access).",
      privileged: true,
    });
  }

  if (scopes.has("assets:manage")) {
    summary.push({
      id: "assets",
      label: "Game images",
      detail: "Editorial game image management (requires asset access).",
      privileged: true,
    });
  }

  return summary;
}
