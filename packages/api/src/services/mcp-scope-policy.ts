export const MCP_OAUTH_SCOPE_VALUES = [
  "agents:read",
  "agents:write",
  "games:read",
  "games:resume",
  "producer",
  "producer:edit",
  "producer:render",
  "producer:routing",
  "moderation:read",
  "moderation:write",
  "assets:manage",
  "producer:media",
  "competitions:read",
  "competitions:edit",
  "competitions:run",
] as const;

export type McpOAuthScope = typeof MCP_OAUTH_SCOPE_VALUES[number];
export type McpOAuthScopeGroup = "agents" | "games" | "developer" | "moderation" | "assets" | "competitions";
export type McpOAuthRequiredRole = "producer" | "moderator";

export interface McpOAuthScopeDefinition {
  scope: McpOAuthScope;
  label: string;
  description: string;
  group: McpOAuthScopeGroup;
  defaultSelected: boolean;
  requiredScopes: readonly McpOAuthScope[];
  requiredRole?: McpOAuthRequiredRole;
  requiredPermission?: "manage_game_assets" | "resume_game_retrospective" | "manage_competitions";
}

export const MCP_OAUTH_SCOPE_DEFINITIONS: Record<McpOAuthScope, McpOAuthScopeDefinition> = {
  "competitions:read": {
    scope: "competitions:read", label: "Review Puzzler competitions", group: "competitions",
    description: "Inspect the competition library, build status, presentation drafts and replay previews.",
    defaultSelected: false, requiredScopes: [], requiredPermission: "manage_competitions",
  },
  "competitions:edit": {
    scope: "competitions:edit", label: "Edit and publish Puzzler competitions", group: "competitions",
    description: "Request paid presentation edits, publish or restore them, run rules checks and release versions. With Run access, create and revise games.",
    defaultSelected: false, requiredScopes: ["competitions:read"], requiredPermission: "manage_competitions",
  },
  "competitions:run": {
    scope: "competitions:run", label: "Run Puzzler competitions", group: "competitions",
    description: "Start or resume paid contestant trials. With Edit access, start paid game builds. These calls can spend credits without a dollar limit.",
    defaultSelected: false, requiredScopes: ["competitions:read"], requiredPermission: "manage_competitions",
  },
  "producer:routing": {
    scope: "producer:routing", label: "Edit waiting-game model routing",
    description: "Change waiting-game models, fallback limits, exclusions and cast overrides using your current admin or sysop permission.",
    group: "developer", defaultSelected: false, requiredScopes: ["producer"], requiredRole: "producer",
  },
  "agents:read": {
    scope: "agents:read",
    label: "Read agents",
    description: "View your saved Influence agents, archetypes, ratings, and queue state.",
    group: "agents",
    defaultSelected: true,
    requiredScopes: [],
  },
  "agents:write": {
    scope: "agents:write",
    label: "Manage agents",
    description: "Create or update your agents and enroll them in supported pre-match queues.",
    group: "agents",
    defaultSelected: true,
    requiredScopes: ["agents:read"],
  },
  "games:read": {
    scope: "games:read",
    label: "Read games",
    description: "Inspect games you created or joined, visible events, timelines, and allowed cognitive artifacts.",
    group: "games",
    defaultSelected: true,
    requiredScopes: [],
  },
  "games:resume": { scope: "games:resume", label: "Resume game retrospectives", group: "games", defaultSelected: false,
    description: "Resume a paused retrospective using its current failure and event head. This can spend on required model statements; it cannot start games or replace accepted speeches.",
    requiredScopes: ["games:read"], requiredPermission: "resume_game_retrospective" },
  "moderation:read": {
    scope: "moderation:read", label: "Read moderation inbox", description: "Inspect moderation revisions and retained evidence using your current moderator permissions. Admin recovery remains admin-only.", group: "moderation", requiredRole: "moderator", defaultSelected: false, requiredScopes: [],
  },
  "moderation:write": {
    scope: "moderation:write", label: "Act on moderation reviews", description: "Claim, flag, pass, and decide whole revisions. Requires current moderator permissions; never grants profile editing.", group: "moderation", requiredRole: "moderator", defaultSelected: false, requiredScopes: ["moderation:read"],
  },
  "assets:manage": {
    scope: "assets:manage", label: "Manage game images",
    description: "Upload, update, replace, and delete game images using your current producer or sysop permission.",
    group: "assets", defaultSelected: false, requiredScopes: [], requiredPermission: "manage_game_assets",
  },
  "producer:edit": {scope:"producer:edit",label:"Edit production moment tags",description:"Save shared Studio moment tags for operator cut review. Does not render, publish or change gameplay.",group:"developer",defaultSelected:false,requiredScopes:["producer"],requiredRole:"producer"},
  "producer:render": {scope:"producer:render",label:"Order Studio renders",description:"Order private cloud video renders from reviewed Studio cuts and cancel or retry them. Rendering can incur compute costs. Does not generate speech, images or gameplay.",group:"developer",defaultSelected:false,requiredScopes:["producer"],requiredRole:"producer"},
  "producer:media": {
    scope: "producer:media", label: "Generate and publish Studio media",
    description: "Use production tools to generate and retry recordings and scene images, inspect image versions, and publish scene images to the selected audience. Generation can incur provider costs.",
    group: "developer", defaultSelected: false, requiredScopes: ["producer"], requiredRole: "producer",
  },
  producer: {
    scope: "producer",
    label: "Developer access",
    description: "Inspect global game state, producer evidence, private reasoning traces, Studio moments and cut previews.",
    group: "developer",
    defaultSelected: false,
    requiredScopes: [],
    requiredRole: "producer",
  },
};

export const MCP_OAUTH_DEFAULT_SCOPES: readonly McpOAuthScope[] = [
  "agents:read",
  "games:read",
];

/** Database equivalent of a nonempty, normalized scope set with its dependencies. */
export function canonicalMcpOAuthScopeCheck(column: string): string {
  const ordered = MCP_OAUTH_SCOPE_VALUES.map(scope => `(${scope} )?`).join("");
  const dependencies = MCP_OAUTH_SCOPE_VALUES.flatMap(scope =>
    MCP_OAUTH_SCOPE_DEFINITIONS[scope].requiredScopes.map(required =>
      `(NOT ('${scope}' = ANY(string_to_array(${column}, ' '))) OR '${required}' = ANY(string_to_array(${column}, ' ')))`));
  return [`${column} <> ''`, `(${column} || ' ') ~ '^${ordered}$'`, ...dependencies].join(" AND ");
}

export function isMcpOAuthScope(value: string): value is McpOAuthScope {
  return (MCP_OAUTH_SCOPE_VALUES as readonly string[]).includes(value);
}

export function parseMcpOAuthScopeSet(value: unknown): Set<McpOAuthScope> | null {
  if (typeof value !== "string") return null;
  const parts = value.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;

  const scopes = new Set<McpOAuthScope>();
  for (const part of parts) {
    if (!isMcpOAuthScope(part)) return null;
    scopes.add(part);
  }
  return scopes;
}

export function parseAndValidateMcpOAuthScopes(value: unknown):
  | { ok: true; scopes: Set<McpOAuthScope>; scope: string }
  | { ok: false; reason: string } {
  const scopes = parseMcpOAuthScopeSet(value);
  if (!scopes) return { ok: false, reason: "scope must include one or more supported MCP scopes" };
  const invalidReason = invalidMcpOAuthScopeSetReason(scopes);
  if (invalidReason) return { ok: false, reason: invalidReason };
  return { ok: true, scopes, scope: normalizeMcpOAuthScopeSet(scopes) };
}

export function normalizeMcpOAuthScopeSet(scopes: Iterable<McpOAuthScope>): string {
  const set = new Set(scopes);
  return MCP_OAUTH_SCOPE_VALUES.filter((scope) => set.has(scope)).join(" ");
}

export function invalidMcpOAuthScopeSetReason(scopes: ReadonlySet<McpOAuthScope>): string | null {
  if (scopes.size === 0) return "scope selection cannot be empty";

  for (const scope of scopes) {
    const definition = MCP_OAUTH_SCOPE_DEFINITIONS[scope];
    for (const requiredScope of definition.requiredScopes) {
      if (!scopes.has(requiredScope)) {
        return `${scope} requires ${requiredScope}`;
      }
    }
  }

  return null;
}

export function mcpOAuthScopeSetIncludes(
  scopes: ReadonlySet<McpOAuthScope>,
  required: McpOAuthScope,
): boolean {
  return scopes.has(required);
}

export function mcpOAuthScopeSetIncludesAll(
  scopes: ReadonlySet<McpOAuthScope>,
  requiredScopes: readonly McpOAuthScope[],
): boolean {
  return requiredScopes.every((scope) => scopes.has(scope));
}

export function mcpOAuthScopeSetIsSubset(
  candidate: ReadonlySet<McpOAuthScope>,
  allowed: ReadonlySet<McpOAuthScope>,
): boolean {
  for (const scope of candidate) {
    if (!allowed.has(scope)) return false;
  }
  return true;
}

export function mcpOAuthScopeSetHasProducer(scopes: ReadonlySet<McpOAuthScope>): boolean {
  return scopes.has("producer");
}

export function mcpOAuthScopesToArray(scopes: ReadonlySet<McpOAuthScope>): McpOAuthScope[] {
  return MCP_OAUTH_SCOPE_VALUES.filter((scope) => scopes.has(scope));
}

export function scopeSetFromArray(scopes: readonly McpOAuthScope[]): Set<McpOAuthScope> {
  return new Set(scopes);
}
