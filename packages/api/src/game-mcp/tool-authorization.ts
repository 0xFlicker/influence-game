import { eq } from "drizzle-orm";
import { puzzlerToolNames, puzzlerToolScopes, type PuzzlerToolName } from "./puzzler-contracts.js";
import {
  invalidMcpOAuthScopeSetReason,
  mcpOAuthScopeSetIncludesAll,
  mcpOAuthScopeSetIsSubset,
  mcpOAuthScopesToArray,
  type McpOAuthRequiredRole,
  type McpOAuthScope,
} from "../services/mcp-scope-policy.js";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  resolveMcpOAuthClientScopeEnvelope,
} from "../services/mcp-oauth.js";
import { isCloudAuthStateActive } from "../lib/aws-dynamodb-auth-state.js";
import {
  projectSnapshotMcpCapabilities,
  resolveUserAuthSnapshot,
} from "../services/auth-state-sync.js";
import type { GameMcpAuthContext } from "./auth.js";
import { productionMediaScopes, productionMediaToolNames, type ProductionMediaToolName } from "./production-media-contracts.js";
import {
  APPLY_LEARNING_REVIEW_TOOL,
  EXPORT_PRODUCER_EVAL_DATASET_TOOL,
  LIST_LEARNING_REVIEW_INPUTS_TOOL,
  LIST_OPEN_LEARNING_REVIEWS_TOOL,
  PREFLIGHT_LEARNING_REVIEW_TOOL,
  READ_PRODUCER_GAME_COST_DETAIL_TOOL,
  READ_LEARNING_REVIEW_TOOL,
  RESOLVE_LEARNING_REVIEW_TOOL,
  RETRY_LEARNING_REVIEW_TOOL,
  START_OR_RESUME_LEARNING_REVIEW_TOOL,
} from "./contracts.js";
import {
  OWNER_LEARNING_MCP_READ_SCOPES,
  OWNER_LEARNING_MCP_WRITE_SCOPES,
} from "../services/owner-learning-mcp-policy.js";

export type GameMcpEligibilityIdentity = Pick<
  GameMcpAuthContext,
  "userId" | "clientId" | "resource"
>;

export interface GameMcpEligibilityRequest extends GameMcpEligibilityIdentity {
  needsProducerRole: boolean;
  needsModerationRole?: boolean;
  needsRetrospectiveRecoveryAccess?: boolean;
  needsCompetitionAccess?: boolean;
}

export interface GameMcpEligibilitySnapshot {
  clientScopes: readonly McpOAuthScope[];
  hasProducerRole: boolean;
  hasModerationRole?: boolean;
  hasRetrospectiveRecoveryAccess?: boolean;
  hasCompetitionAccess?: boolean;
}

export type GameMcpEligibilityResolver = (
  request: GameMcpEligibilityRequest,
) => Promise<GameMcpEligibilitySnapshot | null>;

const RETROSPECTIVE_RECOVERY_ROLES = new Set(["sysop", "admin", "producer"]);

async function loadUserEligibilityRbac(db: DrizzleDB, userId: string) {
  const rows = await db
    .select({
      deletedAt: schema.users.deletedAt,
      bannedAt: schema.users.bannedAt,
      role: schema.roles.name,
      permission: schema.permissions.name,
    })
    .from(schema.users)
    .leftJoin(schema.userRoles, eq(schema.users.id, schema.userRoles.userId))
    .leftJoin(schema.roles, eq(schema.roles.id, schema.userRoles.roleId))
    .leftJoin(schema.rolePermissions, eq(schema.rolePermissions.roleId, schema.roles.id))
    .leftJoin(schema.permissions, eq(schema.permissions.id, schema.rolePermissions.permissionId))
    .where(eq(schema.users.id, userId));

  if (rows.length === 0) {
    return { activeUser: false, hasProducerRole: false, hasModerationRole: false, hasRetrospectiveRecoveryAccess: false, hasCompetitionAccess: false };
  }
  const activeUser = rows[0]!.deletedAt === null && rows[0]!.bannedAt === null;
  let hasProducerRole = false;
  let hasModerationRole = false;
  let hasRecoveryRole = false;
  let hasRecoveryPermission = false;
  let hasCompetitionAccess = false;
  for (const row of rows) {
    if (row.role === "producer") hasProducerRole = true;
    if (row.role && RETROSPECTIVE_RECOVERY_ROLES.has(row.role)) hasRecoveryRole = true;
    if (row.permission === "review_agent_content") hasModerationRole = true;
    if (row.permission === "manage_competitions") hasCompetitionAccess = true;
    if (row.permission === "resume_game_retrospective") hasRecoveryPermission = true;
  }
  return {
    activeUser,
    hasProducerRole,
    hasModerationRole,
    hasRetrospectiveRecoveryAccess: hasRecoveryRole && hasRecoveryPermission,
    hasCompetitionAccess,
  };
}

export function createGameMcpEligibilityResolver(
  db: DrizzleDB,
  options?: { ensureDatabaseReady?: () => Promise<unknown> },
): GameMcpEligibilityResolver {
  return async (request) => {
    const needsProducer = request.needsProducerRole;
    const needsModeration = request.needsModerationRole ?? true;
    const needsRecovery = request.needsRetrospectiveRecoveryAccess ?? true;

    if (!needsProducer && !needsModeration && !needsRecovery && !request.needsCompetitionAccess) {
      const clientScopes = await resolveMcpOAuthClientScopeEnvelope(
        db,
        request.clientId,
        options,
      );
      return clientScopes
        ? { clientScopes, hasProducerRole: false, hasModerationRole: false, hasRetrospectiveRecoveryAccess: false }
        : null;
    }

    const [clientScopes, rbac] = await Promise.all([
      resolveMcpOAuthClientScopeEnvelope(db, request.clientId, options),
      isCloudAuthStateActive()
        ? resolveUserAuthSnapshot(db, request.userId, options).then(projectSnapshotMcpCapabilities)
        : loadUserEligibilityRbac(db, request.userId),
    ]);
    if (!clientScopes) return null;
    if (needsProducer && !rbac.activeUser) return null;
    return {
      clientScopes,
      hasProducerRole: needsProducer ? rbac.hasProducerRole : false,
      hasCompetitionAccess: rbac.activeUser && rbac.hasCompetitionAccess,
      hasModerationRole: needsModeration ? rbac.hasModerationRole : false,
      hasRetrospectiveRecoveryAccess: needsRecovery ? rbac.hasRetrospectiveRecoveryAccess : false,
    };
  };
}

interface GameMcpToolScopeAlternative {
  requiredScopes: readonly McpOAuthScope[];
  catalogBaselineScopes: readonly McpOAuthScope[];
  clientEnvelopeScopes: readonly McpOAuthScope[];
  requiredRole?: McpOAuthRequiredRole;
  requiredRecoveryAccess?: true;
  requiredCompetitionAccess?: true;
}

export interface GameMcpToolAccessSpec {
  name: GameMcpToolName;
  scopeAlternatives: readonly GameMcpToolScopeAlternative[];
}

const SHARED_GAME_READ_TOOLS = [
  "list_games",
  "watch_game_replay",
  "read_game",
  "read_game_results",
  "read_game_retrospective",
  "read_game_cuts",
  "read_game_thinking",
  "read_game_audio",
  "get_rules",
  "search_rules",
  "list_seasons",
  "read_player_profile",
  "read_season_standings",
  "read_season_game_receipts",
  "list_agent_games",
  "read_game_brief",
  "read_jury_breakdown",
  "read_player_game_summary",
  "read_game_turning_points",
  "read_projection",
  "read_round_facts",
  "read_agent_alliances",
  "filter_events",
  "player_timeline",
  "list_cognitive_artifacts",
  "read_cognitive_artifact",
] as const;

const GAME_READ_TOOLS = [
  // Match-completeness subject tools (U8): games:read only — no producer-role
  // alternative that would silently widen private lanes.
  "read_match_manifest",
  "read_match_transcript",
  "read_owned_match_cognition",
  "read_owned_match_narrative",
] as const;

const AGENT_READ_TOOLS = [
  "read_model_catalog",
  "list_archetypes",
  "read_agent_artwork",
  "list_agent_generations",
  "list_agent_voices",
  "list_agents",
  "get_agent",
  "search_agents",
  "get_queue_status",
  "list_open_games",
  "read_agent_season",
  "export_agent_season_data",
] as const;

const AGENT_WRITE_TOOLS = [
  "retry_agent_artwork",
  "decide_agent_artwork",
  "cancel_agent_generation",
  "set_agent_model",
  "generate_agent_visual_reference",
  "crop_agent_portrait",
  "create_agent",
  "update_agent",
  "join_queue",
  "leave_queue",
] as const;

const OWNER_LEARNING_READ_TOOLS = [
  LIST_LEARNING_REVIEW_INPUTS_TOOL,
  LIST_OPEN_LEARNING_REVIEWS_TOOL,
  READ_LEARNING_REVIEW_TOOL,
  PREFLIGHT_LEARNING_REVIEW_TOOL,
] as const;

const OWNER_LEARNING_WRITE_TOOLS = [
  START_OR_RESUME_LEARNING_REVIEW_TOOL,
  RETRY_LEARNING_REVIEW_TOOL,
  APPLY_LEARNING_REVIEW_TOOL,
  RESOLVE_LEARNING_REVIEW_TOOL,
] as const;

const PRODUCER_TOOLS = [
  "get_production_render", "get_production_render_download",
  "read_production_moments", "preview_production_cut",
  "read_game_model_routing",
  "read_producer_visual_production",
  "read_producer_season_diagnostics",
  "inspect_durable_run",
  "read_producer_game_analysis",
  READ_PRODUCER_GAME_COST_DETAIL_TOOL,
  EXPORT_PRODUCER_EVAL_DATASET_TOOL,
  "read_producer_match_narrative",
  "list_trace_manifests",
  "read_trace_content",
  "search_reasoning_traces",
  "read_provider_health",
] as const;

export type GameMcpToolName =
  | PuzzlerToolName
  | ProductionMediaToolName
  | "order_production_render" | "cancel_production_render" | "retry_production_render"
  | "set_game_model_routing"
  | "update_production_moment_tags"
  | "resume_game_retrospective"
  | "read_moderation" | "act_on_moderation"
  | typeof SHARED_GAME_READ_TOOLS[number]
  | typeof GAME_READ_TOOLS[number]
  | typeof AGENT_READ_TOOLS[number]
  | typeof AGENT_WRITE_TOOLS[number]
  | typeof OWNER_LEARNING_READ_TOOLS[number]
  | typeof OWNER_LEARNING_WRITE_TOOLS[number]
  | typeof PRODUCER_TOOLS[number];

const PRODUCER_ALTERNATIVE: GameMcpToolScopeAlternative = {
  requiredScopes: ["producer"],
  catalogBaselineScopes: [],
  clientEnvelopeScopes: ["producer"],
  requiredRole: "producer",
};

const GAME_READ_ALTERNATIVE: GameMcpToolScopeAlternative = {
  requiredScopes: ["games:read"],
  catalogBaselineScopes: ["games:read"],
  clientEnvelopeScopes: ["games:read"],
};
const RETROSPECTIVE_RECOVERY_ALTERNATIVE: GameMcpToolScopeAlternative = { requiredRecoveryAccess: true, requiredScopes: ["games:read", "games:resume"],
  catalogBaselineScopes: ["games:read"], clientEnvelopeScopes: ["games:read", "games:resume"] };

const AGENT_READ_ALTERNATIVE: GameMcpToolScopeAlternative = {
  requiredScopes: ["agents:read"],
  catalogBaselineScopes: ["agents:read"],
  clientEnvelopeScopes: ["agents:read"],
};

const AGENT_WRITE_ALTERNATIVE: GameMcpToolScopeAlternative = {
  requiredScopes: ["agents:read", "agents:write"],
  catalogBaselineScopes: ["agents:read"],
  clientEnvelopeScopes: ["agents:read", "agents:write"],
};

const OWNER_LEARNING_READ_ALTERNATIVE: GameMcpToolScopeAlternative = {
  requiredScopes: OWNER_LEARNING_MCP_READ_SCOPES,
  catalogBaselineScopes: ["agents:read"],
  clientEnvelopeScopes: OWNER_LEARNING_MCP_READ_SCOPES,
};

const OWNER_LEARNING_WRITE_ALTERNATIVE: GameMcpToolScopeAlternative = {
  requiredScopes: OWNER_LEARNING_MCP_WRITE_SCOPES,
  catalogBaselineScopes: OWNER_LEARNING_MCP_READ_SCOPES,
  clientEnvelopeScopes: OWNER_LEARNING_MCP_WRITE_SCOPES,
};

function competitionToolSpecs<T extends PuzzlerToolName>(names: readonly T[]) {
  const entries = names.map(name => {
    const scopes = puzzlerToolScopes(name);
    const access: GameMcpToolAccessSpec = { name, scopeAlternatives: [{
      requiredCompetitionAccess: true, requiredScopes: scopes,
      catalogBaselineScopes: scopes, clientEnvelopeScopes: scopes,
    }] };
    return [name, access];
  });
  return Object.fromEntries(entries) as Record<T, GameMcpToolAccessSpec>;
}

export const GAME_MCP_TOOL_ACCESS = {
  ...competitionToolSpecs(puzzlerToolNames),
  ...specsFor(productionMediaToolNames, [{
    requiredScopes: productionMediaScopes, catalogBaselineScopes: ["producer"], clientEnvelopeScopes: productionMediaScopes, requiredRole: "producer",
  }]),
  ...specsFor(["order_production_render","cancel_production_render","retry_production_render"] as const,[{requiredScopes:["producer","producer:render"],catalogBaselineScopes:["producer"],clientEnvelopeScopes:["producer","producer:render"],requiredRole:"producer"}]),
  set_game_model_routing: {name:"set_game_model_routing",scopeAlternatives:[{requiredScopes:["producer","producer:routing"],catalogBaselineScopes:["producer"],clientEnvelopeScopes:["producer","producer:routing"],requiredRole:"producer"}]},
  update_production_moment_tags: {name:"update_production_moment_tags",scopeAlternatives:[{requiredScopes:["producer","producer:edit"],catalogBaselineScopes:["producer"],clientEnvelopeScopes:["producer","producer:edit"],requiredRole:"producer"}]},
  resume_game_retrospective: { name: "resume_game_retrospective", scopeAlternatives: [RETROSPECTIVE_RECOVERY_ALTERNATIVE] },
  read_moderation: { name: "read_moderation", scopeAlternatives: [{ requiredRole: "moderator", requiredScopes: ["moderation:read"], catalogBaselineScopes: ["moderation:read"], clientEnvelopeScopes: ["moderation:read"] }] },
  act_on_moderation: { name: "act_on_moderation", scopeAlternatives: [{ requiredRole: "moderator", requiredScopes: ["moderation:read", "moderation:write"], catalogBaselineScopes: ["moderation:read"], clientEnvelopeScopes: ["moderation:read", "moderation:write"] }] },
  ...specsFor(SHARED_GAME_READ_TOOLS, [PRODUCER_ALTERNATIVE, GAME_READ_ALTERNATIVE]),
  ...specsFor(GAME_READ_TOOLS, [GAME_READ_ALTERNATIVE]),
  ...specsFor(AGENT_READ_TOOLS, [AGENT_READ_ALTERNATIVE]),
  ...specsFor(AGENT_WRITE_TOOLS, [AGENT_WRITE_ALTERNATIVE]),
  ...specsFor(OWNER_LEARNING_READ_TOOLS, [OWNER_LEARNING_READ_ALTERNATIVE]),
  ...specsFor(OWNER_LEARNING_WRITE_TOOLS, [OWNER_LEARNING_WRITE_ALTERNATIVE]),
  ...specsFor(PRODUCER_TOOLS, [PRODUCER_ALTERNATIVE]),
} satisfies Record<GameMcpToolName, GameMcpToolAccessSpec>;

export type GameMcpToolAccessDecision =
  | {
      known: false;
      catalogEligible: false;
      grantSatisfied: false;
      invocationAllowed: false;
    }
  | {
      known: true;
      catalogEligible: boolean;
      grantSatisfied: boolean;
      invocationAllowed: boolean;
    };

export type GameMcpToolInvocationDecision =
  | {
      outcome: "allowed";
    }
  | {
      outcome: "step_up";
      challengeScopes: readonly McpOAuthScope[];
    }
  | {
      outcome: "unavailable";
    };

export function isGameMcpToolName(name: string): name is GameMcpToolName {
  return Object.hasOwn(GAME_MCP_TOOL_ACCESS, name);
}

export function gameMcpToolNeedsProducerRole(name: GameMcpToolName): boolean {
  return GAME_MCP_TOOL_ACCESS[name].scopeAlternatives.some(
    (alternative) => alternative.requiredRole === "producer",
  );
}

export function gameMcpToolNeedsModerationRole(name: GameMcpToolName): boolean {
  const alternatives: readonly GameMcpToolScopeAlternative[] = GAME_MCP_TOOL_ACCESS[name].scopeAlternatives;
  return alternatives.some(
    (alternative) => alternative.requiredRole === "moderator",
  );
}

export function gameMcpToolNeedsCompetitionAccess(name: GameMcpToolName): boolean {
  const alternatives: readonly GameMcpToolScopeAlternative[] = GAME_MCP_TOOL_ACCESS[name].scopeAlternatives;
  return alternatives.some(alternative => alternative.requiredCompetitionAccess);
}

export function gameMcpToolNeedsRetrospectiveRecoveryAccess(name: GameMcpToolName): boolean {
  const alternatives: readonly GameMcpToolScopeAlternative[] = GAME_MCP_TOOL_ACCESS[name].scopeAlternatives;
  return alternatives.some(
    (alternative) => alternative.requiredRecoveryAccess === true,
  );
}

export function resolveGameMcpToolAccess(
  name: string,
  auth: GameMcpAuthContext,
  eligibility: GameMcpEligibilitySnapshot,
): GameMcpToolAccessDecision {
  if (!isGameMcpToolName(name)) {
    return {
      known: false,
      catalogEligible: false,
      grantSatisfied: false,
      invocationAllowed: false,
    };
  }

  const context = accessContext(auth, eligibility);
  const alternatives = GAME_MCP_TOOL_ACCESS[name].scopeAlternatives;

  return {
    known: true,
    catalogEligible: alternatives.some((alternative) =>
      catalogAllows(alternative, context)
    ),
    grantSatisfied: alternatives.some((alternative) =>
      grantAllows(alternative, context)
    ),
    invocationAllowed: alternatives.some((alternative) =>
      invocationAllows(alternative, context)
    ),
  };
}

export function resolveGameMcpToolInvocation(
  name: string,
  auth: GameMcpAuthContext,
  eligibility: GameMcpEligibilitySnapshot | null,
): GameMcpToolInvocationDecision {
  if (!eligibility || !isGameMcpToolName(name)) {
    return { outcome: "unavailable" };
  }

  const context = accessContext(auth, eligibility);
  if (!mcpOAuthScopeSetIsSubset(context.authScopes, context.clientScopes)) {
    return { outcome: "unavailable" };
  }

  const alternatives = GAME_MCP_TOOL_ACCESS[name].scopeAlternatives;
  if (alternatives.some((alternative) => invocationAllows(alternative, context))) {
    return { outcome: "allowed" };
  }

  const stepUp = alternatives.find((alternative) =>
    catalogAllows(alternative, context)
  );
  if (!stepUp) return { outcome: "unavailable" };

  const challengeScopeSet = new Set<McpOAuthScope>([
    ...auth.scopes,
    ...stepUp.requiredScopes,
  ]);
  if (
    invalidMcpOAuthScopeSetReason(challengeScopeSet) ||
    !mcpOAuthScopeSetIsSubset(challengeScopeSet, context.clientScopes) ||
    (challengeScopeSet.has("producer") && !context.hasProducerRole)
  ) {
    return { outcome: "unavailable" };
  }

  return {
    outcome: "step_up",
    challengeScopes: mcpOAuthScopesToArray(challengeScopeSet),
  };
}

interface GameMcpToolAccessContext {
  authScopes: ReadonlySet<McpOAuthScope>;
  clientScopes: ReadonlySet<McpOAuthScope>;
  hasProducerRole: boolean;
  hasModerationRole?: boolean;
  hasRetrospectiveRecoveryAccess?: boolean;
  hasCompetitionAccess?: boolean;
}

function accessContext(
  auth: GameMcpAuthContext,
  eligibility: GameMcpEligibilitySnapshot,
): GameMcpToolAccessContext {
  return {
    authScopes: new Set(auth.scopes),
    clientScopes: new Set(eligibility.clientScopes),
    hasProducerRole: eligibility.hasProducerRole,
    hasModerationRole: eligibility.hasModerationRole,
    hasRetrospectiveRecoveryAccess: eligibility.hasRetrospectiveRecoveryAccess,
    hasCompetitionAccess: eligibility.hasCompetitionAccess,
  };
}

function roleAllows(
  alternative: GameMcpToolScopeAlternative,
  context: GameMcpToolAccessContext,
): boolean {
  if (alternative.requiredCompetitionAccess && !context.hasCompetitionAccess) return false;
  if (alternative.requiredRecoveryAccess) return context.hasRetrospectiveRecoveryAccess === true;
  if (alternative.requiredRole === "moderator") return context.hasModerationRole === true;
  return alternative.requiredRole !== "producer" || context.hasProducerRole;
}

function clientAllows(
  alternative: GameMcpToolScopeAlternative,
  context: GameMcpToolAccessContext,
): boolean {
  return mcpOAuthScopeSetIncludesAll(
    context.clientScopes,
    alternative.clientEnvelopeScopes,
  );
}

function grantAllows(
  alternative: GameMcpToolScopeAlternative,
  context: GameMcpToolAccessContext,
): boolean {
  return mcpOAuthScopeSetIncludesAll(context.authScopes, alternative.requiredScopes);
}

function catalogAllows(
  alternative: GameMcpToolScopeAlternative,
  context: GameMcpToolAccessContext,
): boolean {
  return roleAllows(alternative, context) &&
    clientAllows(alternative, context) &&
    mcpOAuthScopeSetIncludesAll(
      context.authScopes,
      alternative.catalogBaselineScopes,
    );
}

function invocationAllows(
  alternative: GameMcpToolScopeAlternative,
  context: GameMcpToolAccessContext,
): boolean {
  return roleAllows(alternative, context) &&
    clientAllows(alternative, context) &&
    grantAllows(alternative, context);
}

function specsFor<TName extends GameMcpToolName>(
  names: readonly TName[],
  scopeAlternatives: readonly GameMcpToolScopeAlternative[],
): Record<TName, GameMcpToolAccessSpec> {
  return Object.fromEntries(
    names.map((name) => [name, { name, scopeAlternatives }]),
  ) as unknown as Record<TName, GameMcpToolAccessSpec>;
}
