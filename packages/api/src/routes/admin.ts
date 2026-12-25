import { notifyChampionshipGameCompletion } from "../services/championship-runtime.js";
import { readEpisodePresentations } from "../services/episode-presentation.js";
/**
 * Admin routes for RBAC management.
 *
 * Role-management endpoints require `manage_roles`.
 * Read-only admin surfaces require `view_admin` (or `manage_roles`).
 * Cost-accounting mutations require `manage_cost_accounting` (or `manage_roles`).
 *
 * GET    /api/admin/roles           — List all roles with their permissions
 * GET    /api/admin/permissions     — List all permissions
 * GET    /api/admin/user-roles   — List all account-role assignments
 * POST   /api/admin/user-roles   — Assign role to account
 * DELETE /api/admin/user-roles   — Revoke role from account
 * GET    /api/admin/users           — List all users with their resolved roles
 */

import { Hono, type Context } from "hono";
import { createMiddleware } from "hono/factory";
import { eq, sql, isNull, and, or, asc, like, desc, inArray } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { getPermissionsForUser } from "../db/rbac.js";
import {
  requireAuth,
  requirePermission,
  type AuthEnv,
} from "../middleware/auth.js";
import { parseJsonBody } from "../lib/parse-json-body.js";
import { isUuidShapedPublicIdentity } from "../lib/public-player-identity.js";
import { generateInviteCode } from "../lib/invite-codes.js";
import { getRedactedKernelHealthByGameId } from "../services/game-kernel-health.js";
import { getDurableRunInspection } from "../services/game-durable-run.js";
import { tryRefreshGameWatchStateSummary } from "../services/game-watch-state-summary.js";
import { refreshPublicProjectionsBestEffort } from "../services/public-read-projections.js";
import { syncUserAuthSnapshotToCloud } from "../services/auth-state-sync.js";
import { syncUsersShellStateForGameBestEffort } from "../services/shell-state-sync.js";
import {
  backfillGameCostAccounting,
  getGameCostSummaryMap,
} from "../services/provider-cost-accounting.js";
import { getGameWatchStatsMap } from "../services/watch-tracking.js";
import { getAdminGameCostDetail } from "../services/admin-game-cost-detail.js";
import { readProducerDecisionRepairLedger } from "../services/decision-repair-ledger.js";
import { isProviderSuspendedGame } from "../services/game-resume.js";
import { backfillMissingHouseCuts } from "../services/house-cut-queue.js";
import {
  getPostgameHighlightsDiagnostics,
  type PostgameHighlightsReadStatus,
} from "../services/postgame-highlights.js";
import { getAdminPostgameMedia } from "../services/postgame-media.js";
import {
  reconcilePostgameMediaForGame,
  requestPostgameMedia,
  type PostgameMediaRequestAction,
} from "../services/postgame-media-coordinator.js";
import {
  buildGameCompletionSettlementSummary,
  getGameCompletionSettlementSummaryMap,
} from "../services/game-completion-settlement.js";
import {
  GameCompletionSettlementOperatorError,
  RETRY_GAME_SETTLEMENT_CONFIRMATION,
  parseGameSettlementRetryReason,
  recordDeniedGameSettlementRetry,
  recordInvalidGameSettlementRetry,
  retryCapturedGameCompletionAsOperator,
} from "../services/game-completion-settlement-operator.js";
import { modelLabelFromConfig } from "../lib/model-label.js";
import { getGameSeasonIdentityMap } from "../lib/game-season.js";
import { generateUniqueSlug } from "../lib/slug.js";
import { randomUUID } from "crypto";
import { containsEmailLike, getPublicDisplayName, hasSafePublicDisplayName } from "../lib/display-name.js";
import { projectAuthenticatedPublicIdentity } from "../services/authenticated-public-identity.js";
import { isImportedSyntheticPlayer } from "../services/public-player-identity.js";
import { hasEligibleAgentContent } from "../services/agent-content-eligibility.js";
import {
  isDailyFreeBusyGameStatus,
  removeStandingDailyAgentByAdmin,
} from "../services/queue-enrollment.js";
import {
  allocateImportedAgentProfileName,
  lockAndLoadImportedAgentProfileNameNamespace,
} from "../services/imported-agent-profile-names.js";
import { createAdminAccountRoutes } from "./admin-accounts.js";
import { readAnonymousUsageOverview } from "../services/account-spending.js";
import { ordinaryGameFilter } from "../services/game-visibility";
import { requireRole } from "../middleware/auth.js";

import {
  resolveProviderManifestFromGameConfig,
} from "@influence/engine";
import {
  getAdminOwnerLearningReview,
  listAdminOwnerLearningReviews,
  parseAdminOwnerLearningReviewFilters,
} from "../services/owner-learning-admin.js";
import {
  readOwnerLearningFailureEvidence,
  type ReadOwnerLearningFailureEvidenceResult,
} from "../services/owner-learning-failure-read-model.js";
import {
  getDeploymentAdmissionStatus,
  revokeDeploymentAdmissionLease,
  type DeploymentAdmissionErrorCode,
  type DeploymentAdmissionStatus,
} from "../services/deployment-admission.js";
import {
  DEFAULT_PROVIDER_FAILURE_PAGE_LIMIT,
  getProviderFailureDetail,
  getProviderFailureSummaryMap,
  InvalidProviderFailureCursorError,
  MAX_PROVIDER_FAILURE_PAGE_LIMIT,
  type ProviderFailureSummary,
} from "../services/provider-failure-read-model.js";
import { PrivateTraceReadModel } from "../services/private-trace-read-model.js";
import {
  listProviderHealth,
  projectDailyProviderAdmissionImpact,
  ProviderHealthOperationError,
} from "../services/provider-health.js";
import { resolveDailyFreeProviderManifest } from "../services/daily-provider-manifest.js";
import { applyModelMigration, listModelLifecycle, ModelLifecycleError, previewModelMigration } from "../services/model-lifecycle.js";
import {
  executeProviderHealthProbe,
  type ProviderHealthProbeResult,
} from "../services/provider-health-probe.js";

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createAdminRoutes(
  db: DrizzleDB,
  dependencies: {
    completionSettlement?: Parameters<typeof retryCapturedGameCompletionAsOperator>[2];
    privateTraceReadModel?: Pick<PrivateTraceReadModel, "readProviderAttemptContent">;
    readOwnerLearningFailureEvidence?: typeof readOwnerLearningFailureEvidence;
    executeProviderHealthProbe?: typeof executeProviderHealthProbe;
    ensureDatabaseReady?: () => Promise<"warm" | "woken">;
    onDatabaseWakeFailure?: () => void;
  } = {},
) {
  const app = new Hono<AuthEnv>();

  const requireAdminRead = requirePermission("view_admin", "manage_roles");
  const privateTraceReadModel = dependencies.privateTraceReadModel ?? new PrivateTraceReadModel(db);
  const ownerLearningFailureEvidenceReader = dependencies.readOwnerLearningFailureEvidence
    ?? readOwnerLearningFailureEvidence;
  const requireCurrentProviderFailureRead = createMiddleware<AuthEnv>(async (c, next) => {
    const accountId = c.get("user").id;
    try {
      const current = await getPermissionsForUser(db, accountId);
      if (!current.roles.some((role) => role === "admin" || role === "sysop")) {
        return c.json({ error: "Insufficient permissions" }, 403);
      }
      c.set("userRoles", current.roles);
      c.set("userPermissions", current.permissions);
      c.header("Cache-Control", "private, no-store");
      c.header("Pragma", "no-cache");
      await next();
    } catch {
      return c.json({
        error: "Provider failure permission state is temporarily unavailable",
        code: "provider_failure_permission_unavailable",
        retryable: true,
      }, 503);
    }
  });
  const refreshCurrentOwnerLearningEvidenceRoles = createMiddleware<AuthEnv>(async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    c.header("Pragma", "no-cache");
    const accountId = c.get("user").id;
    let current: Awaited<ReturnType<typeof getPermissionsForUser>>;
    try {
      current = await getPermissionsForUser(db, accountId);
    } catch {
      return c.json({
        error: "Owner review diagnostic permission state is temporarily unavailable",
        code: "owner_learning_diagnostic_permission_unavailable",
        retryable: true,
      }, 503);
    }
    c.set("userRoles", current.roles);
    c.set("userPermissions", current.permissions);
    await next();
  });
  const requireRoleManagement = requirePermission("manage_roles");
  const requirePostgameMediaManagement = requirePermission("manage_postgame_media", "manage_roles");
  const requireFreeQueueManagement = requirePermission("schedule_free_game", "manage_roles");
  const requireDeploymentAdmissionManagement = createMiddleware<AuthEnv>(async (c, next) => {
    const accountId = c.get("user").id;
    try {
      const current = await getPermissionsForUser(db, accountId);
      if (!current.permissions.includes("manage_deployment_admission")) {
        return c.json({ error: "Insufficient permissions" }, 403);
      }
      await next();
    } catch {
      return c.json({
        error: "Deployment admission permission state is temporarily unavailable",
        code: "deployment_admission_permission_unavailable",
        retryable: true,
      }, 503);
    }
  });
  const requireCurrentProviderHealthRead = createMiddleware<AuthEnv>(async (c, next) => {
    const accountId = c.get("user").id;
    try {
      const current = await getPermissionsForUser(db, accountId);
      if (!current.roles.some((role) => role === "admin" || role === "sysop")) {
        return c.json({ error: "Insufficient permissions" }, 403);
      }
      c.header("Cache-Control", "private, no-store");
      c.header("Pragma", "no-cache");
      await next();
    } catch {
      return c.json({
        error: "Provider health permission state is temporarily unavailable",
        code: "provider_health_permission_unavailable",
        retryable: true,
      }, 503);
    }
  });
  const requireCurrentProviderHealthManagement = createMiddleware<AuthEnv>(async (c, next) => {
    const accountId = c.get("user").id;
    try {
      const current = await getPermissionsForUser(db, accountId);
      if (!current.permissions.includes("manage_provider_health")) {
        return c.json({ error: "Insufficient permissions" }, 403);
      }
      c.header("Cache-Control", "private, no-store");
      c.header("Pragma", "no-cache");
      await next();
    } catch {
      return c.json({
        error: "Provider health permission state is temporarily unavailable",
        code: "provider_health_permission_unavailable",
        retryable: true,
      }, 503);
    }
  });
  const canManageCostAccounting = (permissions: string[]) => (
    permissions.includes("manage_cost_accounting") || permissions.includes("manage_roles")
  );

  async function findAdminGameId(idOrSlug: string): Promise<string | null> {
    const game = (await db
      .select({ id: schema.games.id })
      .from(schema.games)
      .where(and(ordinaryGameFilter(), or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)))))[0];
    return game?.id ?? null;
  }

  app.use("/api/admin/puzzler/access", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });

  // All admin routes require authentication. Permissions are applied per-route.
  // Only GET /api/admin/puzzler/access is deferred by database-wake middleware;
  // scope ensureDatabaseReady to that route so non-deferred admin routes do not
  // double-record readiness telemetry on auth snapshot misses.
  const adminAuth = requireAuth(db);
  const deferredAdminAuth = dependencies.ensureDatabaseReady
    ? requireAuth(db, { ensureDatabaseReady: dependencies.ensureDatabaseReady })
    : adminAuth;
  app.use("/api/admin/*", (c, next) =>
    c.req.method === "GET" && c.req.path === "/api/admin/puzzler/access"
      ? deferredAdminAuth(c, next)
      : adminAuth(c, next),
  );
  app.route("/", createAdminAccountRoutes(db));

  app.get("/api/admin/puzzler/access", requirePermission("manage_competitions"), c => c.json({ allowed: true }));

  app.get("/api/admin/model-lifecycle", async c => {
    c.header("Cache-Control", "private, no-store");
    try { return c.json(await listModelLifecycle(db, c.get("user").id)); }
    catch (error) {
      if (error instanceof ModelLifecycleError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });

  app.post("/api/admin/model-lifecycle/:action{preview|apply}", async c => {
    c.header("Cache-Control", "private, no-store");
    const body = await parseJsonBody(c, "POST /api/admin/model-lifecycle");
    try {
      const userId = c.get("user").id;
      return c.json(c.req.param("action") === "preview"
        ? await previewModelMigration(db, userId, body)
        : await applyModelMigration(db, userId, body, body?.previewId));
    } catch (error) {
      if (error instanceof ModelLifecycleError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });

  app.get("/api/admin/deployment-admission", requireDeploymentAdmissionManagement, async (c) => {
    try {
      return c.json(projectAdminDeploymentAdmissionStatus(await getDeploymentAdmissionStatus(db)));
    } catch {
      return c.json({
        error: "Deployment admission state is temporarily unavailable",
        code: "deployment_admission_unavailable",
        retryable: true,
      }, 503);
    }
  });

  app.post(
    "/api/admin/deployment-admission/:leaseId/resume",
    requireDeploymentAdmissionManagement,
    async (c) => {
      const leaseId = c.req.param("leaseId");
      const body = await parseJsonBody(c, "POST /api/admin/deployment-admission/:leaseId/resume");
      const revision = body?.revision;
      const reason = body?.reason;
      if (
        !validUuid(leaseId)
        || typeof revision !== "number"
        || !Number.isSafeInteger(revision)
        || revision < 1
        || typeof reason !== "string"
      ) {
        return c.json({ error: "A valid lease revision and Resume reason are required" }, 400);
      }
      const result = await revokeDeploymentAdmissionLease(db, {
        leaseId,
        expectedRevision: revision,
        revokedBy: c.get("user").id,
        reason,
      });
      if (!result.ok) {
        return c.json(
          { error: result.error, code: result.code, retryable: result.retryable },
          adminDeploymentAdmissionErrorStatus(result.code),
        );
      }
      return c.json({
        schemaVersion: 1 as const,
        outcome: result.outcome,
        leaseId: result.lease.id,
        revision: result.lease.revision,
      });
    },
  );

  app.get("/api/admin/provider-health", requireCurrentProviderHealthRead, async (c) => {
    try {
      const providers = await listProviderHealth(db);
      const dailyImpact = projectDailyProviderAdmissionImpact(
        providers,
        await resolveDailyFreeProviderManifest(db),
      );
      return c.json({
        schemaVersion: 1 as const,
        ...dailyImpact,
        providers,
      });
    } catch {
      return c.json({
        error: "Provider health is temporarily unavailable",
        code: "provider_health_unavailable",
        retryable: true,
      }, 503);
    }
  });

  app.post(
    "/api/admin/provider-health/:scopeKey/probe",
    requireCurrentProviderHealthManagement,
    async (c) => {
      const owner = c.get("user").id;
      try {
        const runProbe = dependencies.executeProviderHealthProbe ?? executeProviderHealthProbe;
        const result: ProviderHealthProbeResult = await runProbe(db, {
          scopeKey: c.req.param("scopeKey"),
          owner,
          allowBeforeCooldown: true,
        });
        return c.json({ schemaVersion: 1 as const, ...result });
      } catch (error) {
        if (error instanceof ProviderHealthOperationError) {
          return c.json({
            error: error.message,
            code: error.code,
            retryable: true,
          }, error.code === "not_found" ? 404 : 409);
        }
        return c.json({
          error: "Provider health probe could not be completed",
          code: "provider_health_probe_unavailable",
          retryable: true,
        }, 503);
      }
    },
  );

  // -------------------------------------------------------------------------
  // GET /api/admin/roles — list all roles with their permissions
  // -------------------------------------------------------------------------

  app.get("/api/admin/roles", requireRoleManagement, async (c) => {
    const allRoles = await db.select().from(schema.roles);

    const rolesWithPerms = await Promise.all(allRoles.map(async (role) => {
      const permRows = await db
        .select({ name: schema.permissions.name })
        .from(schema.rolePermissions)
        .innerJoin(
          schema.permissions,
          sql`${schema.rolePermissions.permissionId} = ${schema.permissions.id}`,
        )
        .where(sql`${schema.rolePermissions.roleId} = ${role.id}`);

      return {
        id: role.id,
        name: role.name,
        description: role.description,
        isSystem: role.isSystem === 1,
        permissions: permRows.map((p) => p.name),
        createdAt: role.createdAt,
      };
    }));

    return c.json(rolesWithPerms);
  });

  // -------------------------------------------------------------------------
  // GET /api/admin/permissions — list all permissions
  // -------------------------------------------------------------------------

  app.get("/api/admin/permissions", requireRoleManagement, async (c) => {
    const allPerms = await db.select().from(schema.permissions);
    return c.json(allPerms);
  });

  // Account grants are the only role authority. Serialize mutations so a
  // concurrent revoke cannot remove the final operator or use revoked authority.
  app.get("/api/admin/user-roles", requireRoleManagement, async (c) => {
    const assignments = await db.select({
      userId: schema.userRoles.userId, roleId: schema.userRoles.roleId,
      roleName: schema.roles.name, grantedBy: schema.userRoles.grantedBy,
      grantedAt: schema.userRoles.grantedAt,
    }).from(schema.userRoles).innerJoin(schema.roles, eq(schema.userRoles.roleId, schema.roles.id));
    return c.json(assignments);
  });

  app.on(["POST", "DELETE"], "/api/admin/user-roles", requireRoleManagement, async (c) => {
    const body = await parseJsonBody(c, "Account role assignment");
    const { userId, publicId, roleId } = body ?? {};
    const byPublicId = typeof publicId === "string" && isUuidShapedPublicIdentity(publicId) && userId === undefined;
    const byUserId = typeof userId === "string" && Boolean(userId.trim()) && publicId === undefined;
    if ((!byPublicId && !byUserId) || typeof roleId !== "string" || !roleId.trim()) {
      return c.json({ error: "Provide one account identifier and a roleId" }, 400);
    }
    const account = byPublicId ? eq(schema.users.publicId, publicId) : eq(schema.users.id, userId);
    const granterId = c.get("user").id;
    const outcome = await db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('influence:role-management', 0))`);
      const authority = await getPermissionsForUser(tx, granterId);
      if (!authority.permissions.includes("manage_roles")) return { syncedUserId: null, response: c.json({ error: "Insufficient permissions" }, 403) };
      const [target] = await tx.select().from(schema.users).where(account).for("no key update");
      if (!target) return { syncedUserId: null, response: c.json({ error: "User not found" }, 404) };
      const targetUserId = target.id;
      const [service] = await tx.select().from(schema.servicePrincipals).where(eq(schema.servicePrincipals.userId, targetUserId));
      if (service || target.walletAddress?.toLowerCase() === "0x0000000000000000000000000000000000000000") {
        return { syncedUserId: null, response: c.json({ error: "Service principals cannot receive human roles" }, 400) };
      }
      const [role] = await tx.select().from(schema.roles).where(eq(schema.roles.id, roleId));
      if (!role) return { syncedUserId: null, response: c.json({ error: "Role not found" }, 404) };
      const condition = and(eq(schema.userRoles.userId, targetUserId), eq(schema.userRoles.roleId, roleId));
      const [existing] = await tx.select().from(schema.userRoles).where(condition);
      if (c.req.method === "POST") {
        if (target.deletedAt) return { syncedUserId: null, response: c.json({ error: "This account is closed." }, 409) };
        if (target.bannedAt) return { syncedUserId: null, response: c.json({ error: "This account is banned." }, 409) };
        if (existing) return { syncedUserId: null, response: c.json({ error: "Role already assigned to this account" }, 409) };
        const [assignment] = await tx.insert(schema.userRoles).values({ userId: targetUserId, roleId, grantedBy: granterId }).returning();
        return { syncedUserId: targetUserId, response: c.json({ ...assignment, roleName: role.name }, 201) };
      }
      if (!existing) return { syncedUserId: null, response: c.json({ error: "Role assignment not found" }, 404) };
      if (role.name === "sysop") {
        const remaining = await tx.select({ id: schema.userRoles.userId }).from(schema.userRoles)
          .innerJoin(schema.users, eq(schema.users.id, schema.userRoles.userId))
          .where(eq(schema.userRoles.roleId, roleId));
        if (remaining.length <= 1) return { syncedUserId: null, response: c.json({ error: "Cannot revoke sysop role — this is the last sysop" }, 403) };
      }
      await tx.delete(schema.userRoles).where(condition);
      return { syncedUserId: targetUserId, response: c.json({ ok: true }) };
    });
    if (outcome.syncedUserId) {
      await syncUserAuthSnapshotToCloud(db, outcome.syncedUserId);
    }
    return outcome.response;
  });

  // -------------------------------------------------------------------------
  // GET /api/admin/users — list all users with their resolved roles and operational metrics
  // -------------------------------------------------------------------------

  app.get("/api/admin/users", (c, next) =>
    c.get("userPermissions").includes("manage_roles") ? next() : requireRole("admin", "sysop")(c, next), async (c) => {
    c.header("Cache-Control", "private, no-store");
    const canManageRoles = c.get("userPermissions").includes("manage_roles");
    const since30dIso = new Date(Date.now() - 30 * 86_400_000).toISOString();

    const [allUsers, agentStatsRows, inferenceStatsRows, inferenceAccountRows] = await Promise.all([
      db.select({
        id: schema.users.id,
        publicId: schema.users.publicId,
        handle: schema.users.handle,
        deletedAt: schema.users.deletedAt,
        bannedAt: schema.users.bannedAt,
        walletAddress: schema.users.walletAddress,
        displayName: schema.users.displayName,
        gamesPlayed: schema.users.gamesPlayed,
        gamesWon: schema.users.gamesWon,
        lastGameAt: schema.users.lastGameAt,
        createdAt: schema.users.createdAt,
        serviceId: schema.servicePrincipals.userId,
      }).from(schema.users)
        .leftJoin(schema.servicePrincipals, eq(schema.servicePrincipals.userId, schema.users.id)),
      db.execute<{
        user_id: string;
        agent_count: number;
        active_agent_count: number;
        last_agent_at: string | null;
      }>(sql`
        SELECT user_id,
          count(*)::int AS agent_count,
          count(*) FILTER (WHERE archived_at IS NULL)::int AS active_agent_count,
          max(greatest(created_at::timestamptz, updated_at::timestamptz))::text AS last_agent_at
        FROM agent_profiles
        GROUP BY user_id
      `),
      db.execute<{
        user_id: string;
        requests_30d: number;
        spend_microusd_30d: number;
        last_inference_at: string | null;
      }>(sql`
        WITH inf AS (
          SELECT user_id, created_at, coalesce(estimated_cost_microusd, 0)::float8 AS cost_microusd
          FROM account_text_operations
          UNION ALL
          SELECT user_id, created_at::timestamptz,
            CASE WHEN status IN ('queued','skipped') OR failure_code LIKE 'generation_%' THEN 0::float8 ELSE coalesce(estimated_cost_microusd, 0)::float8 END
          FROM avatar_generation_requests
          UNION ALL
          SELECT o.user_id, a.created_at::timestamptz, coalesce(a.cost_microusd, 0)::float8
          FROM visual_render_attempts a JOIN visual_render_operations o ON o.id = a.operation_id WHERE o.user_id IS NOT NULL
          UNION ALL
          SELECT r.owner_user_id, c.reserved_at::timestamptz, coalesce(c.actual_cost_microusd, c.estimated_cost_microusd, 0)::float8
          FROM agent_learning_review_calls c JOIN agent_learning_reviews r ON r.id = c.review_id
        )
        SELECT user_id,
          count(*) FILTER (WHERE created_at >= ${since30dIso}::timestamptz)::int AS requests_30d,
          coalesce(sum(cost_microusd) FILTER (WHERE created_at >= ${since30dIso}::timestamptz), 0)::float8 AS spend_microusd_30d,
          max(created_at) AS last_inference_at
        FROM inf
        GROUP BY user_id
      `),
      db.select({
        userId: schema.inferenceAccounts.userId,
        paused: schema.inferenceAccounts.paused,
      }).from(schema.inferenceAccounts),
    ]);

    const agentStatsByUser = new Map(agentStatsRows.map((row) => [row.user_id, row]));
    const inferenceStatsByUser = new Map(inferenceStatsRows.map((row) => [row.user_id, row]));
    const pausedByUser = new Map(inferenceAccountRows.map((row) => [row.userId, row.paused]));

    const maxIso = (...values: Array<string | null | undefined>): string | null => {
      let best: string | null = null;
      let bestMs = -Infinity;
      for (const value of values) {
        if (!value) continue;
        const ms = Date.parse(value);
        if (Number.isFinite(ms) && ms > bestMs) {
          bestMs = ms;
          best = value;
        }
      }
      return best;
    };

    const usersWithRoles = await Promise.all(allUsers.map(async (user) => {
      const {
        publicId,
        serviceId,
        ...serializedUser
      } = user;
      const resolved = await getPermissionsForUser(db, user.id);

      const isServiceAccount = Boolean(serviceId)
        || user.walletAddress?.toLowerCase() === "0x0000000000000000000000000000000000000000";
      const isSynthetic = isImportedSyntheticPlayer(user.walletAddress);
      const isHuman = !isServiceAccount && !isSynthetic;
      const displayName = containsEmailLike(user.displayName)
        ? "Anonymous"
        : isHuman && !hasSafePublicDisplayName(user)
          ? null
          : user.displayName;

      const ag = agentStatsByUser.get(user.id);
      const inf = inferenceStatsByUser.get(user.id);
      const lastActivityAt = maxIso(
        user.createdAt,
        user.lastGameAt,
        ag?.last_agent_at,
        inf?.last_inference_at,
      );

      return {
        ...serializedUser,
        publicId,
        publicProfileId: isSynthetic ? null : publicId,
        displayName,
        publicIdentityOnboarding: isHuman
          ? projectAuthenticatedPublicIdentity(user).publicIdentityOnboarding
          : null,
        canManageRoles: canManageRoles && !user.deletedAt && !user.bannedAt && !isServiceAccount,
        roles: resolved.roles,
        permissions: resolved.permissions,
        isServiceAccount,
        isSynthetic,
        agentCount: Number(ag?.agent_count ?? 0),
        activeAgentCount: Number(ag?.active_agent_count ?? 0),
        inferenceRequests30d: Number(inf?.requests_30d ?? 0),
        inferenceSpendMicrousd30d: Number(inf?.spend_microusd_30d ?? 0),
        lastInferenceAt: inf?.last_inference_at ?? null,
        inferencePaused: pausedByUser.get(user.id) ?? false,
        lastActivityAt,
      };
    }));

    return c.json(usersWithRoles);
  });

  // -------------------------------------------------------------------------
  // GET /api/admin/anonymous-overview — lightweight anonymous usage summary
  // -------------------------------------------------------------------------

  app.get("/api/admin/anonymous-overview", requireAdminRead, async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(await readAnonymousUsageOverview(db));
  });

  // -------------------------------------------------------------------------
  // GET /api/admin/agents — list all agent profiles across all users
  // -------------------------------------------------------------------------

  app.get("/api/admin/agents", requireAdminRead, async (c) => {
    c.header("Cache-Control", "private, no-store");
    const [profiles, lastGameRows, pendingReviewRows] = await Promise.all([
      db
        .select({
          id: schema.agentProfiles.id,
          userId: schema.agentProfiles.userId,
          name: schema.agentProfiles.name,
          backstory: schema.agentProfiles.backstory,
          personality: schema.agentProfiles.personality,
          strategyStyle: schema.agentProfiles.strategyStyle,
          modelPreference: schema.agentProfiles.modelPreference,
          personaKey: schema.agentProfiles.personaKey,
          avatarUrl: schema.agentProfiles.avatarUrl,
          gamesPlayed: schema.agentProfiles.gamesPlayed,
          gamesWon: schema.agentProfiles.gamesWon,
          createdAt: schema.agentProfiles.createdAt,
          updatedAt: schema.agentProfiles.updatedAt,
          ownerWallet: schema.users.walletAddress,
          ownerDisplayName: schema.users.displayName,
          ownerPublicId: schema.users.publicId,
          ownerHandle: schema.users.handle,
          ownerBannedAt: schema.users.bannedAt,
          archivedAt: schema.agentProfiles.archivedAt,
          latestContentRevisionId: schema.agentProfiles.latestContentRevisionId,
          moderationRequired: schema.agentProfiles.moderationRequired,
          contentRevisionId: schema.agentProfiles.contentRevisionId,
        })
        .from(schema.agentProfiles)
        .innerJoin(schema.users, sql`${schema.agentProfiles.userId} = ${schema.users.id}`),
      db.execute<{ agent_profile_id: string; last_game_at: string | null }>(sql`
        SELECT gp.agent_profile_id, max(g.created_at::timestamptz)::text AS last_game_at
        FROM game_players gp
        JOIN games g ON g.id = gp.game_id
        WHERE gp.agent_profile_id IS NOT NULL
        GROUP BY gp.agent_profile_id
      `),
      db.execute<{
        agent_profile_id: string;
        review_id: string;
        status: string;
        disposition: string;
      }>(sql`
        SELECT DISTINCT ON (r.agent_profile_id)
          r.agent_profile_id,
          m.id AS review_id,
          m.status,
          m.disposition
        FROM agent_moderation_reviews m
        JOIN agent_content_revisions r ON r.id = m.content_revision_id
        ORDER BY r.agent_profile_id, (m.status = 'pending') DESC, m.created_at DESC, m.id DESC
      `),
    ]);

    const lastGameByAgent = new Map(lastGameRows.map((row) => [row.agent_profile_id, row.last_game_at]));
    const reviewByAgent = new Map(pendingReviewRows.map((row) => [row.agent_profile_id, row]));

    return c.json(profiles.map((profile) => {
      const {
        latestContentRevisionId,
        contentRevisionId,
        ...serializedProfile
      } = profile;
      const review = reviewByAgent.get(profile.id);
      const pendingModerationReviewId = review?.status === "pending" ? review.review_id : null;
      const moderationStatus: "approved" | "pending" | "rejected" | "unscreened" =
        review?.status === "pending"
          ? "pending"
          : review?.disposition === "rejected"
            ? "rejected"
            : contentRevisionId || !profile.moderationRequired
              ? "approved"
              : "unscreened";
      const lastGameAt = lastGameByAgent.get(profile.id) ?? null;
      const candidates = [profile.createdAt, profile.updatedAt, lastGameAt].filter((v): v is string => Boolean(v));
      const lastActivityAt = candidates.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? profile.updatedAt;

      return {
        ...serializedProfile,
        publicProfileAvailable: hasEligibleAgentContent({
          archivedAt: profile.archivedAt,
          moderationRequired: profile.moderationRequired,
          contentRevisionId,
          latestContentRevisionId,
        }) && !isImportedSyntheticPlayer(profile.ownerWallet),
        ownerDisplayName: containsEmailLike(profile.ownerDisplayName) ? "Anonymous" : profile.ownerDisplayName,
        moderationStatus,
        pendingModerationReviewId,
        lastGameAt,
        lastActivityAt,
      };
    }));
  });

  app.get("/api/admin/owner-learning-reviews", requireAdminRead, async (c) => {
    let filters;
    try {
      filters = parseAdminOwnerLearningReviewFilters(c.req.query());
    } catch (error) {
      return c.json({
        error: error instanceof Error ? error.message : "Invalid owner learning review filters",
      }, 400);
    }
    return c.json(await listAdminOwnerLearningReviews(db, filters));
  });

  app.get("/api/admin/owner-learning-reviews/:reviewId", requireAdminRead, async (c) => {
    const review = await getAdminOwnerLearningReview(db, c.req.param("reviewId"));
    if (!review) return c.json({ error: "Review not found" }, 404);
    return c.json(review);
  });

  app.get(
    "/api/admin/owner-learning-reviews/:reviewId/diagnostics/:diagnosticId/content",
    refreshCurrentOwnerLearningEvidenceRoles,
    async (c) => {
      const maxBytes = boundedIntegerQuery(c.req.query("maxBytes"), 256 * 1024, 1, 1024 * 1024);
      const offsetBytes = boundedIntegerQuery(c.req.query("offsetBytes"), 0, 0, Number.MAX_SAFE_INTEGER);
      if (maxBytes === null || offsetBytes === null) {
        return c.json({ error: "Invalid bounded content range" }, 400);
      }
      const result = await ownerLearningFailureEvidenceReader(db, {
        reviewId: c.req.param("reviewId"),
        diagnosticId: c.req.param("diagnosticId"),
        accessor: {
          userId: c.get("user").id,
          roles: c.get("userRoles"),
        },
        purpose: "admin_owner_learning_failure_read_content",
        maxBytes,
        offsetBytes,
      });
      if (!result.ok) {
        const status = ownerLearningFailureContentStatus(result.status);
        return c.json({
          schemaVersion: 1 as const,
          state: result.status,
          error: result.error,
          retryable: result.status === "pending"
            || result.status === "degraded"
            || result.status === "storage_error",
        }, status);
      }
      const { sanitizedMessage, ...diagnostic } = result.response.diagnostic;
      return c.json({
        schemaVersion: 1 as const,
        state: result.response.truncated
          ? "partial" as const
          : result.response.offsetBytes === 0
            ? "complete" as const
            : "final_chunk" as const,
        ...result.response,
        diagnostic: {
          ...diagnostic,
          message: sanitizedMessage,
        },
      });
    },
  );

  app.get("/api/admin/free-queue", requireAdminRead, async (c) => {
    const [rows, waitingGames] = await Promise.all([db.select({
      userId: schema.freeGameQueue.userId,
      agentProfileId: schema.freeGameQueue.agentProfileId,
      agentName: schema.agentProfiles.name,
      joinedAt: schema.freeGameQueue.joinedAt,
      consecutiveMisses: schema.freeGameQueue.consecutiveMisses,
      displayName: schema.users.displayName,
      walletAddress: schema.users.walletAddress,
    }).from(schema.freeGameQueue)
      .innerJoin(schema.agentProfiles, eq(schema.freeGameQueue.agentProfileId, schema.agentProfiles.id))
      .innerJoin(schema.users, eq(schema.freeGameQueue.userId, schema.users.id))
      .orderBy(asc(schema.freeGameQueue.joinedAt)), db.select({
        id: schema.games.id,
        slug: schema.games.slug,
        status: schema.games.status,
      }).from(schema.games).where(and(
        eq(schema.games.gameKind, "influence"),
        eq(schema.games.trackType, "free"),
        eq(schema.games.status, "waiting"),
      )).orderBy(desc(schema.games.createdAt)).limit(1)]);
    const waitingGame = waitingGames[0] ?? null;

    const gameRows = rows.length === 0 ? [] : await db.select({
        userId: schema.gamePlayers.userId,
        id: schema.games.id,
        slug: schema.games.slug,
        status: schema.games.status,
        createdAt: schema.games.createdAt,
      }).from(schema.gamePlayers)
        .innerJoin(schema.games, eq(schema.gamePlayers.gameId, schema.games.id))
        .where(and(
          inArray(schema.gamePlayers.userId, rows.map((row) => row.userId)),
          eq(schema.games.gameKind, "influence"),
          eq(schema.games.trackType, "free"),
        )).orderBy(desc(schema.games.createdAt));
    const lastGameByOwner = new Map<string, (typeof gameRows)[number]>();
    const activeGameByOwner = new Map<string, (typeof gameRows)[number]>();
    for (const game of gameRows) {
      if (!game.userId) continue;
      if (!lastGameByOwner.has(game.userId)) lastGameByOwner.set(game.userId, game);
      if (isDailyFreeBusyGameStatus(game.status)
        && !activeGameByOwner.has(game.userId)) {
        activeGameByOwner.set(game.userId, game);
      }
    }
    const entries = rows.map((row) => {
      const activeGame = activeGameByOwner.get(row.userId);
      const lastGame = lastGameByOwner.get(row.userId);
      return {
        userId: row.userId,
        ownerLabel: getPublicDisplayName(row),
        agentProfileId: row.agentProfileId,
        agentName: row.agentName,
        joinedAt: row.joinedAt,
        consecutiveMisses: row.consecutiveMisses,
        status: activeGame ? "in-game" as const : "eligible" as const,
        activeGame: activeGame ? {
          id: activeGame.id,
          slug: activeGame.slug ?? activeGame.id,
          status: activeGame.status,
        } : null,
        lastGame: lastGame ? {
          id: lastGame.id,
          slug: lastGame.slug ?? lastGame.id,
          status: lastGame.status,
          createdAt: lastGame.createdAt,
        } : null,
      };
    });
    const eligibleEntries = entries.filter((entry) => entry.status === "eligible");
    return c.json({
      eligibleCount: eligibleEntries.length,
      availableHumanSeats: 12,
      longestWaitSince: eligibleEntries[0]?.joinedAt ?? null,
      waitingGame,
      entries,
    });
  });

  app.delete("/api/admin/free-queue/:userId", requireFreeQueueManagement, async (c) => {
    return c.json(await removeStandingDailyAgentByAdmin(db, c.req.param("userId")));
  });

  // -------------------------------------------------------------------------
  // GET /api/admin/avatar-generations — list generated-avatar attempts
  // -------------------------------------------------------------------------

  app.get("/api/admin/avatar-generations", requireAdminRead, async (c) => {
    const limit = clampAdminLimit(Number(c.req.query("limit") ?? 50));
    const rows = await db
      .select({
        id: schema.avatarGenerationRequests.id,
        userId: schema.avatarGenerationRequests.userId,
        agentProfileId: schema.avatarGenerationRequests.agentProfileId,
        agentName: schema.agentProfiles.name,
        purpose: schema.avatarGenerationRequests.purpose,
        status: schema.avatarGenerationRequests.status,
        triggerSource: schema.avatarGenerationRequests.triggerSource,
        provider: schema.avatarGenerationRequests.provider,
        model: schema.avatarGenerationRequests.model,
        providerRequestId: schema.avatarGenerationRequests.providerRequestId,
        estimatedCostMicrousd: schema.avatarGenerationRequests.estimatedCostMicrousd,
        failureCode: schema.avatarGenerationRequests.failureCode,
        failureMessage: schema.avatarGenerationRequests.failureMessage,
        safeMetadata: schema.avatarGenerationRequests.safeMetadata,
        createdAt: schema.avatarGenerationRequests.createdAt,
        updatedAt: schema.avatarGenerationRequests.updatedAt,
        completedAt: schema.avatarGenerationRequests.completedAt,
      })
      .from(schema.avatarGenerationRequests)
      .leftJoin(schema.agentProfiles, eq(schema.avatarGenerationRequests.agentProfileId, schema.agentProfiles.id))
      .orderBy(desc(schema.avatarGenerationRequests.createdAt))
      .limit(limit);

    return c.json(rows.map((row) => ({
      ...row,
      safeMetadata: redactAvatarAdminMetadata(row.safeMetadata),
    })));
  });

  // -------------------------------------------------------------------------
  // GET /api/admin/avatar-changes — list avatar mutation history
  // -------------------------------------------------------------------------

  app.get("/api/admin/avatar-changes", requireAdminRead, async (c) => {
    const limit = clampAdminLimit(Number(c.req.query("limit") ?? 50));
    const rows = await db
      .select({
        id: schema.avatarChangeEvents.id,
        userId: schema.avatarChangeEvents.userId,
        agentProfileId: schema.avatarChangeEvents.agentProfileId,
        agentName: schema.agentProfiles.name,
        generationRequestId: schema.avatarChangeEvents.generationRequestId,
        source: schema.avatarChangeEvents.source,
        status: schema.avatarChangeEvents.status,
        actorUserId: schema.avatarChangeEvents.actorUserId,
        previousAvatarUrl: schema.avatarChangeEvents.previousAvatarUrl,
        newAvatarUrl: schema.avatarChangeEvents.newAvatarUrl,
        safeMetadata: schema.avatarChangeEvents.safeMetadata,
        createdAt: schema.avatarChangeEvents.createdAt,
      })
      .from(schema.avatarChangeEvents)
      .leftJoin(schema.agentProfiles, eq(schema.avatarChangeEvents.agentProfileId, schema.agentProfiles.id))
      .orderBy(desc(schema.avatarChangeEvents.createdAt))
      .limit(limit);

    return c.json(rows.map((row) => ({
      ...row,
      safeMetadata: redactAvatarAdminMetadata(row.safeMetadata),
    })));
  });

  // -------------------------------------------------------------------------
  // GET /api/admin/games — list all games including hidden ones
  // -------------------------------------------------------------------------

  app.get("/api/admin/games/:idOrSlug/durable-run", requireAdminRead, async (c) => {
    const result = await getDurableRunInspection(db, c.req.param("idOrSlug"));
    if (!result.ok) {
      return c.json({ error: result.error }, result.statusCode);
    }
    return c.json(result.response);
  });

  app.post("/api/admin/games/:idOrSlug/completion-settlement/retry", async (c) => {
    const gameId = await findAdminGameId(c.req.param("idOrSlug") ?? "");
    if (!gameId) return c.json({ error: "Game not found", code: "game_not_found" }, 404);

    const body = await parseJsonBody(c, "POST /api/admin/games/:idOrSlug/completion-settlement/retry");
    const reason = parseGameSettlementRetryReason(body?.reason);
    const confirmation = typeof body?.confirmation === "string" ? body.confirmation : "";
    const user = c.get("user");
    const permissions = c.get("userPermissions") ?? [];

    if (!permissions.includes("retry_game_settlement")) {
      await recordDeniedGameSettlementRetry(db, {
        gameId,
        actorUserId: user.id,
        ...(reason && { requestedReason: reason }),
      });
      return c.json({ error: "Insufficient permissions", code: "settlement_retry_denied" }, 403);
    }

    if (!reason || confirmation !== RETRY_GAME_SETTLEMENT_CONFIRMATION) {
      await recordInvalidGameSettlementRetry(db, {
        gameId,
        actorUserId: user.id,
        ...(reason && { requestedReason: reason }),
        reasonCode: "invalid_request",
      });
      return c.json({
        error: `A safe reason and exact confirmation ${RETRY_GAME_SETTLEMENT_CONFIRMATION} are required`,
        code: "settlement_retry_invalid_request",
      }, 400);
    }

    try {
      const result = await retryCapturedGameCompletionAsOperator(db, {
        gameId,
        actorUserId: user.id,
        requestedReason: reason,
      }, dependencies.completionSettlement);
      await notifyChampionshipGameCompletion(db, gameId);
      const [watchRefresh, mediaReconciliation] = await Promise.all([
        tryRefreshGameWatchStateSummary(db, gameId, "completion_settlement_operator_retry"),
        reconcilePostgameMediaForGame(db, gameId).catch((error) => {
          console.warn(
            `[completion-settlement] Media reconciliation failed for game ${gameId}:`,
            error instanceof Error ? error.name : "UnknownError",
          );
          return null;
        }),
        refreshPublicProjectionsBestEffort(db, { kind: "game_completed", gameId }),
      ]);
      return c.json({
        outcome: result.outcome,
        settlement: result.settlement,
        watchRefreshed: watchRefresh?.ok === true,
        mediaReconciliation,
      });
    } catch (error) {
      if (error instanceof GameCompletionSettlementOperatorError) {
        return c.json({ error: error.message, code: error.code }, 409);
      }
      console.error(
        `[completion-settlement] Operator retry failed for game ${gameId}:`,
        error instanceof Error ? error.name : "UnknownError",
      );
      return c.json({
        error: "Completion settlement retry failed. The sealed result remains pending.",
        code: "settlement_retry_failed",
      }, 500);
    }
  });

  app.get("/api/admin/games/:idOrSlug/costs", requireAdminRead, async (c) => {
    const result = await getAdminGameCostDetail(db, c.req.param("idOrSlug"));
    if (!result.ok) {
      return c.json({ error: result.error }, result.statusCode);
    }
    return c.json(result.detail);
  });

  app.get("/api/admin/games/:idOrSlug/decision-repairs", requireAdminRead, async (c) => {
    const gameId = await findAdminGameId(c.req.param("idOrSlug"));
    if (!gameId) return c.json({ error: "Game not found" }, 404);
    const ledger = await readProducerDecisionRepairLedger(db, gameId);
    return c.json(ledger);
  });

  app.get(
    "/api/admin/games/:idOrSlug/provider-failures",
    requireCurrentProviderFailureRead,
    async (c) => {
      const gameId = await findAdminGameId(c.req.param("idOrSlug"));
      if (!gameId) return c.json({ error: "Game not found" }, 404);
      const limit = boundedIntegerQuery(
        c.req.query("limit"),
        DEFAULT_PROVIDER_FAILURE_PAGE_LIMIT,
        1,
        MAX_PROVIDER_FAILURE_PAGE_LIMIT,
      );
      if (limit === null) {
        return c.json({ error: "Invalid provider failure page limit" }, 400);
      }
      try {
        return c.json(await getProviderFailureDetail(db, gameId, {
          cursor: c.req.query("cursor"),
          limit,
        }));
      } catch (error) {
        if (error instanceof InvalidProviderFailureCursorError) {
          return c.json({ error: error.message }, 400);
        }
        return c.json({
          schemaVersion: 1 as const,
          gameId,
          state: "unavailable" as const,
          error: "Provider failure evidence is temporarily unavailable",
          retryable: true,
        }, 503);
      }
    },
  );

  app.get(
    "/api/admin/games/:idOrSlug/provider-failures/:manifestId/content",
    requireCurrentProviderFailureRead,
    async (c) => {
      const gameId = await findAdminGameId(c.req.param("idOrSlug"));
      if (!gameId) return c.json({ error: "Game not found" }, 404);
      const maxBytes = boundedIntegerQuery(c.req.query("maxBytes"), 64 * 1024, 1, 256 * 1024);
      const offsetBytes = boundedIntegerQuery(c.req.query("offsetBytes"), 0, 0, Number.MAX_SAFE_INTEGER);
      if (maxBytes === null || offsetBytes === null) {
        return c.json({ error: "Invalid bounded content range" }, 400);
      }
      const result = await privateTraceReadModel.readProviderAttemptContent(
        c.req.param("manifestId"),
        {
          gameId,
          purpose: "admin_provider_failure_read_content",
          accessor: {
            userId: c.get("user").id,
            roles: c.get("userRoles"),
            permissions: c.get("userPermissions"),
          },
          maxBytes,
          offsetBytes,
        },
      );
      if (!result.ok) {
        const status = result.status === "not_found" ? 404
          : result.status === "denied" ? 403
            : result.status === "expired" || result.status === "redacted" ? 410
              : 503;
        return c.json({
          schemaVersion: 1 as const,
          state: "unavailable" as const,
          status: result.status,
          error: result.error,
          retryable: result.status === "storage_error",
        }, status);
      }
      return c.json({
        schemaVersion: 1 as const,
        state: result.response.truncated
          ? "partial" as const
          : result.response.offsetBytes === 0
            ? "complete" as const
            : "final_chunk" as const,
        ...result.response,
      });
    },
  );

  app.get("/api/admin/games/:idOrSlug/postgame/highlights/diagnostics", requireAdminRead, async (c) => {
    const result = await getPostgameHighlightsDiagnostics(db, c.req.param("idOrSlug"));
    if (!result.ok) {
      return postgameHighlightsErrorResponse(c, result);
    }
    return c.json(result);
  });

  app.get("/api/admin/games/:idOrSlug/postgame/media", requireAdminRead, async (c) => {
    const gameId = await findAdminGameId(c.req.param("idOrSlug") ?? "");
    if (!gameId) return c.json({ error: "Game not found" }, 404);
    return c.json(await getAdminPostgameMedia(db, gameId));
  });

  const requestPostgameMediaAction = (action: PostgameMediaRequestAction) => async (c: Context<AuthEnv>) => {
    const body = await parseJsonBody(c, `POST /api/admin/games/:idOrSlug/postgame/media/${action}`);
    const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
    const confirmation = typeof body?.confirmation === "string" ? body.confirmation : "";
    if (!reason || confirmation !== action.toUpperCase()) {
      return c.json({ error: `reason and confirmation ${action.toUpperCase()} are required` }, 400);
    }
    const gameId = await findAdminGameId(c.req.param("idOrSlug") ?? "");
    if (!gameId) return c.json({ error: "Game not found" }, 404);
    const result = await requestPostgameMedia(db, {
      gameId,
      actorUserId: c.get("user").id,
      action,
      reason,
      source: "admin_route",
    });
    if (result.outcome === "not_completed") {
      return c.json({ error: "Postgame media can only be requested for completed games" }, 409);
    }
    return c.json(result, result.outcome === "queued" ? 202 : 200);
  };

  app.post(
    "/api/admin/games/:idOrSlug/postgame/media/backfill",
    requirePostgameMediaManagement,
    requestPostgameMediaAction("backfill"),
  );
  app.post(
    "/api/admin/games/:idOrSlug/postgame/media/rerender",
    requirePostgameMediaManagement,
    requestPostgameMediaAction("rerender"),
  );

  app.post("/api/admin/house-cuts/backfill", requirePostgameMediaManagement, async (c) => {
    const body = await parseJsonBody(c, "POST /api/admin/house-cuts/backfill");
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Expected a JSON object body" }, 400);
    }
    if (body.preview !== undefined && typeof body.preview !== "boolean") {
      return c.json({ error: "preview must be a boolean" }, 400);
    }
    if (
      body.limit !== undefined
      && (typeof body.limit !== "number" || !Number.isSafeInteger(body.limit) || body.limit < 1 || body.limit > 50)
    ) {
      return c.json({ error: "limit must be an integer between 1 and 50" }, 400);
    }
    const rawKind = body.gameKind;
    if (rawKind !== undefined && rawKind !== "influence" && rawKind !== "werewolf") {
      return c.json({ error: "gameKind must be 'influence' or 'werewolf'" }, 400);
    }
    const result = await backfillMissingHouseCuts(db, {
      limit: body.limit,
      gameKind: rawKind,
      preview: body.preview === true,
    });
    return c.json(result, result.queued && result.gameIds.length > 0 ? 202 : 200);
  });

  app.post("/api/admin/games/:idOrSlug/costs/backfill", async (c) => {
    const userPermissions = c.get("userPermissions") ?? [];
    const user = c.get("user");

    if (!canManageCostAccounting(userPermissions)) {
      await db.insert(schema.gameCostAccountingAuditEvents).values({
        id: randomUUID(),
        actorUserId: user.id,
        action: "backfill_game",
        outcome: "denied",
        safeMetadata: { reason: "insufficient_permissions" },
      });
      return c.json({ error: "Insufficient permissions" }, 403);
    }

    const gameId = await findAdminGameId(c.req.param("idOrSlug"));
    if (!gameId) {
      return c.json({ error: "Game not found" }, 404);
    }

    try {
      const result = await backfillGameCostAccounting(db, gameId, {
        actorUserId: user.id,
      });
      return c.json(result);
    } catch (error) {
      await db.insert(schema.gameCostAccountingAuditEvents).values({
        id: randomUUID(),
        gameId,
        actorUserId: user.id,
        action: "backfill_game",
        outcome: "failed",
        safeMetadata: {
          error: error instanceof Error ? error.name : "UnknownError",
        },
      });
      throw error;
    }
  });

  app.get("/api/admin/games", requireAdminRead, async (c) => {
    const rows = await db.select().from(schema.games).where(eq(schema.games.gameKind, "influence"));
    const gameIds = rows.map((game) => game.id);
    let canReadProviderFailures = false;
    let providerFailureAccessUnavailable = false;
    try {
      const accountId = c.get("user").id;
      if (accountId) {
        const current = await getPermissionsForUser(db, accountId);
        canReadProviderFailures = current.roles.some((role) => role === "admin" || role === "sysop");
      }
    } catch {
      providerFailureAccessUnavailable = true;
    }
    if (canReadProviderFailures || providerFailureAccessUnavailable) {
      c.header("Cache-Control", "private, no-store");
      c.header("Pragma", "no-cache");
    }
    const suspendedIds = rows.filter((game) => game.status === "suspended").map((game) => game.id);
    const [kernelHealthByGameId, costSummaryByGameId, seasonById, settlementByGameId, providerFailureResult, episodes, houseCutJobRows, suspendedOwners, suspendedExecutions, watchStatsByGameId] = await Promise.all([
      getRedactedKernelHealthByGameId(db, gameIds),
      getGameCostSummaryMap(db, gameIds),
      getGameSeasonIdentityMap(db, rows.map((game) => game.seasonId)),
      getGameCompletionSettlementSummaryMap(db, gameIds),
      canReadProviderFailures
        ? getProviderFailureSummaryMap(db, gameIds)
          .then((summaries) => ({ ok: true as const, summaries }))
          .catch(() => ({ ok: false as const }))
        : Promise.resolve({ ok: false as const }),
      readEpisodePresentations(db, rows),
      gameIds.length > 0
        ? db.select({
            gameId: schema.houseCutJobs.gameId,
            audience: schema.houseCutJobs.audience,
            status: schema.houseCutJobs.status,
          }).from(schema.houseCutJobs).where(inArray(schema.houseCutJobs.gameId, gameIds))
        : Promise.resolve([]),
      suspendedIds.length > 0
        ? db.select({
            gameId: schema.gameRunOwners.gameId,
            failureReason: schema.gameRunOwners.failureReason,
          })
            .from(schema.gameRunOwners)
            .where(inArray(schema.gameRunOwners.gameId, suspendedIds))
            .orderBy(desc(schema.gameRunOwners.createdAt))
        : Promise.resolve([]),
      suspendedIds.length > 0
        ? db.select({
            gameId: schema.gameExecutionStates.gameId,
            status: schema.gameExecutionStates.status,
          })
            .from(schema.gameExecutionStates)
            .where(inArray(schema.gameExecutionStates.gameId, suspendedIds))
        : Promise.resolve([]),
      getGameWatchStatsMap(db, gameIds),
    ]);

    const latestFailureBySuspendedGameId = new Map<string, string | null>();
    for (const owner of suspendedOwners) {
      if (!latestFailureBySuspendedGameId.has(owner.gameId)) {
        latestFailureBySuspendedGameId.set(owner.gameId, owner.failureReason);
      }
    }
    const executionStatusBySuspendedGameId = new Map(
      suspendedExecutions.map((row) => [row.gameId, row.status]),
    );

    const houseCutsByGameId = new Map<string, Map<string, string>>();
    for (const row of houseCutJobRows) {
      let byAudience = houseCutsByGameId.get(row.gameId);
      if (!byAudience) {
        byAudience = new Map();
        houseCutsByGameId.set(row.gameId, byAudience);
      }
      byAudience.set(row.audience, row.status);
    }

    const summaries = await Promise.all(rows.map(async (game) => {
      const config = JSON.parse(game.config);
      let modelLabel: string;
      let modelConfigurationError: string | undefined;
      try {
        modelLabel = modelLabelFromConfig(config);
      } catch {
        modelLabel = "Invalid model configuration";
        modelConfigurationError = "Model configuration is missing or invalid. Inspect this game before starting it.";
        console.warn(`[admin] Invalid model configuration for game ${game.id}`);
      }
      const completionSettlement = settlementByGameId.get(game.id)
        ?? buildGameCompletionSettlementSummary(null);
      const players = await db
        .select()
        .from(schema.gamePlayers)
        .where(eq(schema.gamePlayers.gameId, game.id));

      const result = await db
        .select()
        .from(schema.gameResults)
        .where(eq(schema.gameResults.gameId, game.id));

      const winnerPlayer = result[0]?.winnerId
        ? players.find((p) => p.id === result[0]!.winnerId)
        : null;
      const winnerPersona = winnerPlayer
        ? JSON.parse(winnerPlayer.persona)
        : null;

      const houseCuts = game.status === "completed" && !game.hiddenAt ? (() => {
        const expected = game.gameKind === "werewolf" ? ["mystery", "omniscient"] : ["public"];
        const statuses = houseCutsByGameId.get(game.id);
        let ready = 0, failed = 0, pending = 0, missing = 0;
        for (const audience of expected) {
          const status = statuses?.get(audience);
          if (status === "ready") ready += 1;
          else if (status === "failed") failed += 1;
          else if (status === "queued" || status === "running") pending += 1;
          else missing += 1;
        }
        return { ready, failed, pending, missing };
      })() : undefined;

      return {
        id: game.id,
        slug: game.slug,
        episode: episodes.get(game.id),
        status: game.status,
        playerCount: game.maxPlayers ?? config.maxPlayers ?? players.length,
        currentRound: result[0]?.roundsPlayed ?? 0,
        maxRounds: config.maxRounds ?? 10,
        currentPhase: game.status === "completed" ? "END" : game.status === "suspended" ? "SUSPENDED" : "INIT",
        phaseTimeRemaining: null,
        alivePlayers: players.length,
        eliminatedPlayers: 0,
        modelSelection: config.modelSelection,
        modelLabel,
        visibility: config.visibility ?? "public",
        visualMode: config.visualMode === true,
        visualPaused: game.status === "suspended" && Boolean(config.visualPause),
        providerSuspended: isProviderSuspendedGame({
          status: game.status,
          config,
          latestOwnerFailureReason: latestFailureBySuspendedGameId.get(game.id),
          executionStatus: executionStatusBySuspendedGameId.get(game.id),
          hasSettlementOrResult: completionSettlement.state !== "not_applicable" || result.length > 0,
        }),
        trackType: game.trackType,
        seasonId: game.seasonId ?? undefined,
        season: game.seasonId ? seasonById.get(game.seasonId) : undefined,
        winner: winnerPersona?.name ?? undefined,
        winnerPersona: winnerPersona?.personality ?? undefined,
        errorInfo: completionSettlement.state === "pending"
          ? "Finalizing results."
          : completionSettlement.state === "repair_required"
            ? "Results under review."
            : modelConfigurationError ?? config.errorInfo ?? undefined,
        createdAt: game.createdAt,
        startedAt: game.startedAt ?? undefined,
        completedAt: game.endedAt ?? undefined,
        hidden: !!game.hiddenAt,
        hiddenAt: game.hiddenAt ?? undefined,
        kernelHealth: kernelHealthByGameId.get(game.id),
        cost: costSummaryByGameId.get(game.id) ?? null,
        viewCount: watchStatsByGameId.get(game.id)?.viewCount ?? 0,
        completionSettlement,
        ...(houseCuts && { houseCuts }),
        ...((canReadProviderFailures || providerFailureAccessUnavailable) && {
          providerFailures: providerFailureResult.ok
            ? providerFailureResult.summaries.get(game.id) ?? emptyProviderFailureSummary()
            : {
                schemaVersion: 1 as const,
                state: "unavailable" as const,
                error: "Provider failure summaries are temporarily unavailable",
                retryable: true,
              },
        }),
      };
    }));

    const settlementPriority = { repair_required: 0, pending: 1, completed: 2, not_applicable: 2 } as const;
    summaries.sort((left, right) => {
      const settlementOrder = settlementPriority[left.completionSettlement.state]
        - settlementPriority[right.completionSettlement.state];
      return settlementOrder !== 0
        ? settlementOrder
        : Date.parse(right.createdAt) - Date.parse(left.createdAt);
    });
    return c.json(summaries);
  });

  // =========================================================================
  // Invite Code Management
  // =========================================================================

  // -------------------------------------------------------------------------
  // GET /api/admin/settings/invite — get invite code settings
  // -------------------------------------------------------------------------

  app.get("/api/admin/settings/invite", requirePermission("view_admin", "manage_roles", "manage_invites"), async (c) => {
    const setting = (await db
      .select()
      .from(schema.appSettings)
      .where(eq(schema.appSettings.key, "invite_required")))[0];

    return c.json({
      inviteRequired: setting?.value === "true",
    });
  });

  // -------------------------------------------------------------------------
  // PATCH /api/admin/settings/invite — toggle invite code requirement
  // -------------------------------------------------------------------------

  app.patch("/api/admin/settings/invite", requirePermission("manage_invites"), async (c) => {
    const body = await parseJsonBody(c, "PATCH /api/admin/settings/invite");
    if (body?.inviteRequired === undefined) {
      return c.json({ error: "inviteRequired is required" }, 400);
    }

    const value = body.inviteRequired ? "true" : "false";
    const now = new Date().toISOString();

    await db
      .insert(schema.appSettings)
      .values({ key: "invite_required", value, updatedAt: now })
      .onConflictDoUpdate({
        target: schema.appSettings.key,
        set: { value, updatedAt: now },
      });

    await refreshPublicProjectionsBestEffort(db, { kind: "auth_settings_changed" });

    return c.json({ inviteRequired: body.inviteRequired });
  });

  // -------------------------------------------------------------------------
  // GET /api/admin/invite-codes — list invite codes with filters
  // -------------------------------------------------------------------------

  app.get("/api/admin/invite-codes", requirePermission("manage_invites"), async (c) => {
    const userId = c.req.query("userId");
    const status = c.req.query("status"); // "available" | "used" | undefined (all)

    let query = db
      .select({
        id: schema.inviteCodes.id,
        code: schema.inviteCodes.code,
        ownerId: schema.inviteCodes.ownerId,
        usedById: schema.inviteCodes.usedById,
        usedAt: schema.inviteCodes.usedAt,
        createdAt: schema.inviteCodes.createdAt,
        ownerDisplayName: schema.users.displayName,
        ownerWalletAddress: schema.users.walletAddress,
      })
      .from(schema.inviteCodes)
      .innerJoin(schema.users, eq(schema.inviteCodes.ownerId, schema.users.id))
      .$dynamic();

    const conditions = [];
    if (userId) conditions.push(eq(schema.inviteCodes.ownerId, userId));
    if (status === "available") conditions.push(isNull(schema.inviteCodes.usedById));
    if (status === "used") conditions.push(sql`${schema.inviteCodes.usedById} IS NOT NULL`);
    if (conditions.length > 0) query = query.where(and(...conditions));

    const rows = await query;
    return c.json(rows.map((row) => {
      const {
        ...serializedRow
      } = row;
      return {
        ...serializedRow,
        ownerDisplayName: containsEmailLike(row.ownerDisplayName) ? "Anonymous" : row.ownerDisplayName,
      };
    }));
  });

  // -------------------------------------------------------------------------
  // POST /api/admin/invite-codes — generate codes for a user
  // -------------------------------------------------------------------------

  app.post("/api/admin/invite-codes", requirePermission("manage_invites"), async (c) => {
    const body = await parseJsonBody(c, "POST /api/admin/invite-codes");
    if (!body?.userId) {
      return c.json({ error: "userId is required" }, 400);
    }

    const count = Math.min(Math.max(Number(body.count) || 5, 1), 100);
    const userId = body.userId as string;

    // Verify user exists
    const user = (await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, userId)))[0];

    if (!user) {
      return c.json({ error: "User not found" }, 404);
    }

    const codes = Array.from({ length: count }, () => ({
      id: randomUUID(),
      code: generateInviteCode(),
      ownerId: userId,
    }));

    await db.insert(schema.inviteCodes).values(codes);

    return c.json({
      generated: count,
      codes: codes.map((c) => c.code),
    }, 201);
  });

  // -------------------------------------------------------------------------
  // POST /api/admin/invite-codes/refill — bulk refill: ensure min codes
  // -------------------------------------------------------------------------

  app.post("/api/admin/invite-codes/refill", requirePermission("manage_invites"), async (c) => {
    const body = await parseJsonBody(c, "POST /api/admin/invite-codes/refill");
    const minCodes = Math.min(Math.max(Number(body?.minCodes) || 5, 1), 100);
    const minAgeDays = Number(body?.minAgeDays) || 0;

    // Get eligible users
    const cutoff = minAgeDays > 0
      ? new Date(Date.now() - minAgeDays * 86400000).toISOString()
      : null;

    let usersQuery = db
      .select({ id: schema.users.id })
      .from(schema.users)
      .$dynamic();

    if (cutoff) {
      usersQuery = usersQuery.where(
        sql`${schema.users.createdAt} <= ${cutoff}`,
      );
    }

    const eligibleUsers = await usersQuery;
    let totalGenerated = 0;

    for (const user of eligibleUsers) {
      // Count available (unused) codes
      const countResult = (await db
        .select({ count: sql<number>`count(*)` })
        .from(schema.inviteCodes)
        .where(
          and(
            eq(schema.inviteCodes.ownerId, user.id),
            isNull(schema.inviteCodes.usedById),
          ),
        ))[0];

      const available = Number(countResult?.count ?? 0);
      const needed = minCodes - available;

      if (needed > 0) {
        const codes = Array.from({ length: needed }, () => ({
          id: randomUUID(),
          code: generateInviteCode(),
          ownerId: user.id,
        }));
        await db.insert(schema.inviteCodes).values(codes);
        totalGenerated += needed;
      }
    }

    return c.json({
      usersProcessed: eligibleUsers.length,
      totalGenerated,
    });
  });

  // =========================================================================
  // Game Export / Import / Remote Games
  // =========================================================================

  // -------------------------------------------------------------------------
  // GET /api/admin/export-game/:idOrSlug — export a complete game as JSON
  // -------------------------------------------------------------------------

  app.get("/api/admin/export-game/:idOrSlug", requireAdminRead, async (c) => {
    const idOrSlug = c.req.param("idOrSlug");

    const game = (await db
      .select()
      .from(schema.games)
      .where(and(ordinaryGameFilter(), or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)))))[0];

    if (!game) {
      return c.json({ error: "Game not found" }, 404);
    }

    // Players with inlined agent profiles
    const players = await db
      .select()
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, game.id));

    const agentProfileIds = players
      .map((p) => p.agentProfileId)
      .filter((id): id is string => id != null);

    const agentProfileMap = new Map<string, typeof schema.agentProfiles.$inferSelect>();
    if (agentProfileIds.length > 0) {
      const profiles = await db
        .select()
        .from(schema.agentProfiles)
        .where(
          or(...agentProfileIds.map((id) => eq(schema.agentProfiles.id, id))),
        );
      for (const p of profiles) agentProfileMap.set(p.id, p);
    }

    const playersExport = players.map((p) => ({
      id: p.id,
      gameId: p.gameId,
      userId: p.userId,
      agentProfileId: p.agentProfileId,
      persona: p.persona,
      agentConfig: p.agentConfig,
      joinedAt: p.joinedAt,
      agentProfile: p.agentProfileId
        ? agentProfileMap.get(p.agentProfileId) ?? null
        : null,
    }));

    // Transcripts (omit serial ID)
    const transcriptRows = await db
      .select({
        gameId: schema.transcripts.gameId,
        round: schema.transcripts.round,
        phase: schema.transcripts.phase,
        fromPlayerId: schema.transcripts.fromPlayerId,
        scope: schema.transcripts.scope,
        toPlayerIds: schema.transcripts.toPlayerIds,
        roomId: schema.transcripts.roomId,
        roomMetadata: schema.transcripts.roomMetadata,
        text: schema.transcripts.text,
        thinking: schema.transcripts.thinking,
        timestamp: schema.transcripts.timestamp,
        createdAt: schema.transcripts.createdAt,
      })
      .from(schema.transcripts)
      .where(eq(schema.transcripts.gameId, game.id))
      .orderBy(asc(schema.transcripts.timestamp));

    // Game results
    const resultRow = (await db
      .select()
      .from(schema.gameResults)
      .where(eq(schema.gameResults.gameId, game.id)))[0] ?? null;

    // Agent memories
    const memories = await db
      .select()
      .from(schema.agentMemories)
      .where(eq(schema.agentMemories.gameId, game.id));

    // Build export (omit createdById)
    const { createdById: _omit, ...gameData } = game;

    return c.json({
      version: 1,
      exportedAt: new Date().toISOString(),
      sourceEnv: process.env.SOURCE_ENV ?? "unknown",
      game: gameData,
      players: playersExport,
      transcripts: transcriptRows,
      result: resultRow,
      agentMemories: memories,
    });
  });

  // -------------------------------------------------------------------------
  // POST /api/admin/import-game — import a previously exported game
  // -------------------------------------------------------------------------

  app.post("/api/admin/import-game", requirePermission("manage_game_imports"), async (c) => {
    const body = await parseJsonBody(c, "POST /api/admin/import-game");
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const exportData = body;

    // Validate required fields
    if (exportData.version !== 1) {
      return c.json({ error: "Unsupported export version" }, 400);
    }
    if (!exportData.game || !exportData.players || !exportData.transcripts) {
      return c.json({ error: "Missing required fields: game, players, transcripts" }, 400);
    }

    const importedGame = exportData.game as Record<string, unknown>;
    const importedPlayers = exportData.players as Array<Record<string, unknown>>;
    const importedTranscripts = exportData.transcripts as Array<Record<string, unknown>>;
    const importedResult = exportData.result as Record<string, unknown> | null;
    const importedMemories = (exportData.agentMemories ?? []) as Array<Record<string, unknown>>;

    let importedConfig: Record<string, unknown>;
    try {
      importedConfig = JSON.parse(importedGame.config as string) as Record<string, unknown>;
      const manifest = resolveProviderManifestFromGameConfig(importedConfig);
      for (const entry of manifest) {
        if (entry.model.evaluationStatus !== "game-ready") {
          return c.json({ error: "Imported game provider manifest contains a model that is not game-ready" }, 400);
        }
      }
      const primary = manifest[0]!;
      delete importedConfig.modelTier;
      importedConfig.modelSelection = {
        catalogId: primary.catalogId,
        reasoningPolicy: primary.reasoningPolicy,
      };
      importedConfig.providerManifest = manifest.map((entry) => ({
        catalogId: entry.catalogId,
        reasoningPolicy: entry.reasoningPolicy,
        ...(entry.maxCallsPerGame !== undefined && {
          maxCallsPerGame: entry.maxCallsPerGame,
        }),
      }));
    } catch {
      return c.json({ error: "Imported game requires a valid provider manifest" }, 400);
    }

    // Resolve slug collision
    let slug = importedGame.slug as string | null;
    if (slug) {
      const existing = (await db
        .select({ slug: schema.games.slug })
        .from(schema.games)
        .where(eq(schema.games.slug, slug)))[0];

      if (existing) {
        // Find next available -copy-N suffix
        const likePattern = `${slug}-copy-%`;
        const copies = await db
          .select({ slug: schema.games.slug })
          .from(schema.games)
          .where(like(schema.games.slug, likePattern));

        const maxN = copies.reduce((max, row) => {
          const match = (row.slug ?? "").match(/-copy-(\d+)$/);
          return match?.[1] ? Math.max(max, parseInt(match[1], 10)) : max;
        }, 0);

        slug = `${slug}-copy-${maxN + 1}`;
      }
    }
    if (!slug) {
      slug = await generateUniqueSlug(async (candidate) => {
        const existing = await db
          .select({ id: schema.games.id })
          .from(schema.games)
          .where(eq(schema.games.slug, candidate));
        return existing.length > 0;
      });
    }

    // UUID remapping tables
    const gameIdMap = new Map<string, string>(); // old game id → new game id
    const playerIdMap = new Map<string, string>(); // old player id → new player id
    const userIdMap = new Map<string, string>(); // old user id → new synthetic user id
    const resultIdMap = new Map<string, string>(); // old result id → new result id
    const memoryIdMap = new Map<string, string>(); // old memory id → new memory id

    const newGameId = randomUUID();
    gameIdMap.set(importedGame.id as string, newGameId);

    try {
      await db.transaction(async (tx) => {
        const {
          existingProfileIds,
          occupiedNames: occupiedProfileNames,
        } = await lockAndLoadImportedAgentProfileNameNamespace(tx);

        // 1. Create synthetic users for each player's userId
        const seenUserIds = new Set<string>();
        for (const player of importedPlayers) {
          const oldUserId = player.userId as string | null;
          if (!oldUserId || seenUserIds.has(oldUserId)) continue;
          seenUserIds.add(oldUserId);

          const newUserId = randomUUID();
          userIdMap.set(oldUserId, newUserId);

          // Derive display name from persona
          let displayName = "Imported Player";
          try {
            const persona = JSON.parse(player.persona as string);
            if (typeof persona.name === "string" && !containsEmailLike(persona.name)) displayName = persona.name;
          } catch { /* ignore parse errors */ }

          await tx.insert(schema.users).values({
            id: newUserId,
            walletAddress: `imported-${oldUserId}`,
            displayName,
          });
        }

        // 2. Create/reuse agent profiles
        for (const player of importedPlayers) {
          const profile = player.agentProfile as Record<string, unknown> | null;
          if (!profile) continue;

          const profileId = profile.id as string;
          if (!existingProfileIds.has(profileId)) {
            const ownerId = userIdMap.get(profile.userId as string) ?? (profile.userId as string);
            const importedName = allocateImportedAgentProfileName(
              profile.name,
              occupiedProfileNames,
            );
            await tx.insert(schema.agentProfiles).values({
              id: profileId,
              userId: ownerId,
              name: importedName,
              backstory: (profile.backstory as string) ?? null,
              personality: profile.personality as string,
              strategyStyle: (profile.strategyStyle as string) ?? null,
              personaKey: (profile.personaKey as string) ?? null,
              avatarUrl: (profile.avatarUrl as string) ?? null,
              gamesPlayed: (profile.gamesPlayed as number) ?? 0,
              gamesWon: (profile.gamesWon as number) ?? 0,
            });
            existingProfileIds.add(profileId);
          }
        }

        // 3. Insert game
        await tx.insert(schema.games).values({
          id: newGameId,
          slug,
          config: JSON.stringify(importedConfig),
          status: importedGame.status as "waiting" | "in_progress" | "completed" | "cancelled",
          trackType: importedGame.trackType as "custom" | "free",
          minPlayers: importedGame.minPlayers as number,
          maxPlayers: importedGame.maxPlayers as number,
          createdById: null, // omitted per spec
          startedAt: (importedGame.startedAt as string) ?? null,
          endedAt: (importedGame.endedAt as string) ?? null,
          hiddenAt: (importedGame.hiddenAt as string) ?? null,
        });

        // 4. Insert game players with new IDs
        for (const player of importedPlayers) {
          const oldPlayerId = player.id as string;
          const newPlayerId = randomUUID();
          playerIdMap.set(oldPlayerId, newPlayerId);

          await tx.insert(schema.gamePlayers).values({
            id: newPlayerId,
            gameId: newGameId,
            userId: userIdMap.get(player.userId as string) ?? null,
            agentProfileId: (player.agentProfileId as string) ?? null,
            persona: player.persona as string,
            agentConfig: player.agentConfig as string,
          });
        }

        const remapPlayerRef = (value: unknown): unknown => {
          if (!value || typeof value !== "object") return value;
          const ref = value as Record<string, unknown>;
          return {
            ...ref,
            id: typeof ref.id === "string" ? (playerIdMap.get(ref.id) ?? ref.id) : ref.id,
          };
        };

        const remapRoomMetadata = (value: unknown): string | null => {
          if (!value) return null;
          try {
            const metadata = typeof value === "string" ? JSON.parse(value) : value;
            if (!metadata || typeof metadata !== "object") {
              return typeof value === "string" ? value : JSON.stringify(value);
            }

            const record = metadata as Record<string, unknown>;
            const diagnostics = record.diagnostics && typeof record.diagnostics === "object"
              ? record.diagnostics as Record<string, unknown>
              : undefined;

            const remapped = {
              ...record,
              rooms: Array.isArray(record.rooms)
                ? record.rooms.map((room) => {
                    if (!room || typeof room !== "object") return room;
                    const roomRecord = room as Record<string, unknown>;
                    return {
                      ...roomRecord,
                      playerIds: Array.isArray(roomRecord.playerIds)
                        ? roomRecord.playerIds.map((id) => typeof id === "string" ? (playerIdMap.get(id) ?? id) : id)
                        : roomRecord.playerIds,
                    };
                  })
                : record.rooms,
              ...(diagnostics && {
                diagnostics: {
                  ...diagnostics,
                  eligiblePlayers: Array.isArray(diagnostics.eligiblePlayers)
                    ? diagnostics.eligiblePlayers.map(remapPlayerRef)
                    : diagnostics.eligiblePlayers,
                  choices: Array.isArray(diagnostics.choices)
                    ? diagnostics.choices.map((choice) => {
                        if (!choice || typeof choice !== "object") return choice;
                        const choiceRecord = choice as Record<string, unknown>;
                        return {
                          ...choiceRecord,
                          player: remapPlayerRef(choiceRecord.player),
                        };
                      })
                    : diagnostics.choices,
                  allocatedRooms: Array.isArray(diagnostics.allocatedRooms)
                    ? diagnostics.allocatedRooms.map((room) => {
                        if (!room || typeof room !== "object") return room;
                        const roomRecord = room as Record<string, unknown>;
                        return {
                          ...roomRecord,
                          players: Array.isArray(roomRecord.players)
                            ? roomRecord.players.map(remapPlayerRef)
                            : roomRecord.players,
                        };
                      })
                    : diagnostics.allocatedRooms,
                },
              }),
            };
            return JSON.stringify(remapped);
          } catch {
            return typeof value === "string" ? value : null;
          }
        };

        // 5. Insert transcripts (remapping fromPlayerId, toPlayerIds, and room metadata)
        for (const t of importedTranscripts) {
          const fromPlayerId = t.fromPlayerId as string | null;
          const remappedFrom = fromPlayerId ? (playerIdMap.get(fromPlayerId) ?? fromPlayerId) : null;

          let remappedToPlayerIds: string | null = null;
          if (t.toPlayerIds) {
            try {
              const toIds = JSON.parse(t.toPlayerIds as string) as string[];
              const remapped = toIds.map((id) => playerIdMap.get(id) ?? id);
              remappedToPlayerIds = JSON.stringify(remapped);
            } catch {
              remappedToPlayerIds = t.toPlayerIds as string;
            }
          }

          await tx.insert(schema.transcripts).values({
            gameId: newGameId,
            round: t.round as number,
            phase: t.phase as string,
            fromPlayerId: remappedFrom,
            scope: t.scope as "public" | "mingle" | "whisper" | "system" | "diary" | "thinking" | "huddle",
            toPlayerIds: remappedToPlayerIds,
            roomId: (t.roomId as number) ?? null,
            roomMetadata: remapRoomMetadata(t.roomMetadata),
            text: t.text as string,
            thinking: (t.thinking as string | null) ?? null,
            timestamp: t.timestamp as number,
          });
        }

        // 6. Insert game result (remap winnerId)
        if (importedResult) {
          const newResultId = randomUUID();
          resultIdMap.set(importedResult.id as string, newResultId);

          const oldWinnerId = importedResult.winnerId as string | null;
          const newWinnerId = oldWinnerId ? (playerIdMap.get(oldWinnerId) ?? oldWinnerId) : null;

          await tx.insert(schema.gameResults).values({
            id: newResultId,
            gameId: newGameId,
            winnerId: newWinnerId,
            roundsPlayed: importedResult.roundsPlayed as number,
            tokenUsage: importedResult.tokenUsage as string,
          });
        }

        // 7. Insert agent memories (remap agentId)
        for (const m of importedMemories) {
          const newMemId = randomUUID();
          memoryIdMap.set(m.id as string, newMemId);

          const oldAgentId = m.agentId as string;
          const newAgentId = playerIdMap.get(oldAgentId) ?? oldAgentId;

          await tx.insert(schema.agentMemories).values({
            id: newMemId,
            gameId: newGameId,
            agentId: newAgentId,
            round: m.round as number,
            memoryType: m.memoryType as string,
            subject: (m.subject as string) ?? null,
            content: m.content as string,
          });
        }
      });
      await tryRefreshGameWatchStateSummary(db, newGameId, "admin_import");
      await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId: newGameId, gameSlug: slug });
      await syncUsersShellStateForGameBestEffort(db, newGameId, {
        nextActions: true,
        ownerLearning: true,
      });

      return c.json({ id: newGameId, gameId: newGameId, slug }, 201);
    } catch (err) {
      console.error("[import-game] Transaction failed:", err);
      return c.json({
        error: "Import failed — transaction rolled back",
        detail: err instanceof Error ? err.message : String(err),
      }, 500);
    }
  });

  return app;
}

function emptyProviderFailureSummary(): ProviderFailureSummary {
  return {
    schemaVersion: 1,
    state: "empty",
    failureCount: 0,
    exactFailureCount: 0,
    rateLimitCount: 0,
    recoveredCount: 0,
    terminalCount: 0,
    degradedCount: 0,
    transitionedCount: 0,
    lastFailureAt: null,
  };
}

function boundedIntegerQuery(
  value: string | undefined,
  defaultValue: number,
  minimum: number,
  maximum: number,
): number | null {
  if (value === undefined) return defaultValue;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : null;
}

function ownerLearningFailureContentStatus(
  status: Extract<ReadOwnerLearningFailureEvidenceResult, { ok: false }>["status"],
): 200 | 403 | 404 | 503 {
  switch (status) {
    case "not_found":
      return 404;
    case "denied":
      return 403;
    case "pending":
    case "degraded":
    case "legacy_unavailable":
      return 200;
    case "integrity_mismatch":
    case "storage_error":
      return 503;
  }
}

function projectAdminDeploymentAdmissionStatus(status: DeploymentAdmissionStatus) {
  return {
    schemaVersion: 1 as const,
    admissionBlocked: status.admissionBlocked,
    activeGameCount: status.activeGameCount,
    lease: status.lease ? {
      id: status.lease.id,
      revision: status.lease.revision,
      candidateSha: status.lease.candidateSha,
      sourceRepository: status.lease.sourceRepository,
      workflowRunId: status.lease.workflowRunId,
      workflowRunAttempt: status.lease.workflowRunAttempt,
      actor: status.lease.actor,
      phase: status.lease.phase,
      status: status.lease.status,
      acquiredAt: status.lease.acquiredAt,
      heartbeatAt: status.lease.heartbeatAt,
      expiresAt: status.lease.expiresAt,
      absoluteDeadlineAt: status.lease.absoluteDeadlineAt,
      canResume: status.lease.phase === "draining" || status.lease.phase === "validating",
    } : null,
  };
}

function adminDeploymentAdmissionErrorStatus(
  code: DeploymentAdmissionErrorCode,
): 400 | 404 | 409 | 503 {
  if (code === "lease_not_found") return 404;
  if (code === "deployment_admission_unavailable") return 503;
  if (code === "invalid_transition" || code === "invalid_provenance") return 400;
  return 409;
}

function validUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function postgameHighlightsErrorResponse(
  c: Context<AuthEnv>,
  result: { status: PostgameHighlightsReadStatus; error: string },
) {
  if (result.status === "not_found") {
    return c.json({ error: result.error, status: result.status }, 404);
  }
  return c.json({ error: result.error, status: result.status }, 409);
}

function clampAdminLimit(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.max(1, Math.min(Math.floor(value), 200));
}

function redactAvatarAdminMetadata(value: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!value) return null;
  const redacted: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const normalized = key.toLowerCase().replaceAll("_", "");
    if (
      normalized.includes("prompt")
      || normalized.includes("secret")
      || normalized.includes("token")
      || normalized.includes("originaldataurl")
      || normalized.includes("providerasseturl")
      || normalized === "draftprofile"
    ) {
      continue;
    }
    redacted[key] = entry;
  }
  return redacted;
}
