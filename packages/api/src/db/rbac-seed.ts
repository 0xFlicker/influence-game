/**
 * Influence Game — RBAC Seed Data
 *
 * Seeds permissions, roles, role-permission mappings, and the initial sysop
 * assignment. Idempotent — safe to run on every startup.
 */

import { randomUUID } from "crypto";
import { eq, sql } from "drizzle-orm";
import type { DrizzleDB } from "./index.js";
import { schema } from "./index.js";

// ---------------------------------------------------------------------------
// Seed definitions
// ---------------------------------------------------------------------------

const PERMISSIONS = [
  { name: "manage_competitions", description: "Build, qualify and operate House competition games" },
  { name: "manage_award_definitions", description: "Define reusable account and agent awards" },
  { name: "dispatch_championship", description: "Dispatch and reconcile explicitly activated championship events" },
  { name: "manage_championships", description: "Manage competition drafts and frozen fields" },
  { name: "manage_awards", description: "Grant and revoke evidence-backed account and agent awards" },
  { name: "manage_invites", description: "Manage signup policy and redeemable invite codes" },
  { name: "manage_game_imports", description: "Import uploaded game exports" },
  { name: "manage_game_assets", description: "Manage editorial game images" },
  { name: "review_agent_content", description: "Claim and review character content revisions" },
  { name: "review_moderation_escalations", description: "Review content escalated to admins" },
  { name: "undo_moderation", description: "Undo character moderation decisions with an audit trail" },
  { name: "manage_roles", description: "Assign and revoke roles to accounts" },
  { name: "create_game", description: "Create new games" },
  { name: "start_game", description: "Start waiting games" },
  { name: "join_game", description: "Join open games" },
  { name: "stop_game", description: "Stop or cancel running games" },
  { name: "resume_game_retrospective", description: "Resume an explicitly paused game retrospective with a matching failure and event head" },
  { name: "fill_game", description: "Fill AI player slots" },
  { name: "view_admin", description: "Access the admin panel" },
  { name: "manage_cost_accounting", description: "Backfill, rebuild, and reconcile admin game cost accounting" },
  { name: "manage_postgame_media", description: "Backfill and rerender House Highlights postgame media" },
  { name: "manage_deployment_admission", description: "Inspect and Resume production release admission" },
  { name: "manage_provider_health", description: "Run fenced provider health probes and resume provider-backed admission" },
  { name: "manage_seasons", description: "Create, close, and finalize rated Influence seasons" },
  { name: "retry_game_settlement", description: "Retry a sealed completion settlement" },
  { name: "schedule_free_game", description: "Trigger daily free game draw and start" },
  { name: "hide_game", description: "Hide/unhide games from public lists" },
] as const;

const ROLES = [
  {
    name: "sysop",
    description: "Super-admin with all permissions",
    isSystem: 1,
    permissions: PERMISSIONS.map((p) => p.name),
  },
  {
    name: "admin",
    description: "Game operations and admin panel access",
    isSystem: 1,
    permissions: [
      "review_agent_content",
      "review_moderation_escalations",
      "undo_moderation",
      "create_game",
      "start_game",
      "stop_game",
      "resume_game_retrospective",
      "fill_game",
      "view_admin",
      "manage_invites",
      "manage_game_imports",
      "schedule_free_game",
      "hide_game",
      "manage_postgame_media",
      "manage_deployment_admission",
      "manage_provider_health",
      "manage_seasons",
      "manage_championships",
      "manage_competitions",
      "dispatch_championship",
      "manage_awards",
      "retry_game_settlement",
    ],
  },
  {
    name: "moderator",
    description: "Review character submissions without general admin access",
    isSystem: 1,
    permissions: ["review_agent_content"],
  },
  {
    name: "gamer",
    description: "Limited game operator who can create, fill, and start games",
    isSystem: 1,
    permissions: [
      "create_game",
      "start_game",
      "fill_game",
    ],
  },
  {
    name: "puzzlemaster",
    description: "Build, qualify and publish games in the Puzzler library",
    isSystem: 1,
    permissions: ["manage_competitions"],
  },
  {
    name: "producer",
    description: "Can authorize producer MCP access and manage game images",
    isSystem: 1,
    permissions: ["manage_game_assets", "resume_game_retrospective"],
  },
  {
    name: "player",
    description: "Standard player who can join games",
    isSystem: 0,
    permissions: ["join_game"],
  },
] as const;

// ---------------------------------------------------------------------------
// Seed runner
// ---------------------------------------------------------------------------

export async function seedRBAC(db: DrizzleDB): Promise<void> {
  await db.transaction(async (tx) => {
    // 1. Seed permissions — bulk upsert by name
    await tx
      .insert(schema.permissions)
      .values(
        PERMISSIONS.map((perm) => ({
          id: randomUUID(),
          name: perm.name,
          description: perm.description,
        })),
      )
      .onConflictDoNothing({ target: schema.permissions.name });

    const existingPermissions = await tx
      .select({ id: schema.permissions.id, name: schema.permissions.name })
      .from(schema.permissions);
    const permissionIds = new Map(existingPermissions.map((row) => [row.name, row.id]));

    // 2. Seed roles — bulk upsert by name, keeping producer description current
    await tx
      .insert(schema.roles)
      .values(
        ROLES.map((role) => ({
          id: randomUUID(),
          name: role.name,
          description: role.description,
          isSystem: role.isSystem,
        })),
      )
      .onConflictDoNothing({ target: schema.roles.name });

    const producerRole = ROLES.find((role) => role.name === "producer");
    if (producerRole) {
      await tx
        .update(schema.roles)
        .set({ description: producerRole.description })
        .where(eq(schema.roles.name, "producer"));
    }

    const existingRoles = await tx
      .select({ id: schema.roles.id, name: schema.roles.name })
      .from(schema.roles);
    const roleIds = new Map(existingRoles.map((row) => [row.name, row.id]));

    // 3. Seed role_permissions — bulk insert, ignoring existing mappings
    const rolePermissionRows = ROLES.flatMap((role) => {
      const roleId = roleIds.get(role.name)!;
      return role.permissions.map((permName) => ({
        roleId,
        permissionId: permissionIds.get(permName)!,
      }));
    });
    if (rolePermissionRows.length > 0) {
      await tx
        .insert(schema.rolePermissions)
        .values(rolePermissionRows)
        .onConflictDoNothing();
    }
  });

  await bootstrapSysop(db);

  console.log(
    `[rbac-seed] Seeded ${PERMISSIONS.length} permissions, ${ROLES.length} roles`,
  );
}

/** Initial bootstrap only. Final-sysop protection prevents startup resurrection. */
export async function bootstrapSysop(
  db: Pick<DrizzleDB, "transaction">,
): Promise<void> {
  const address = process.env.ADMIN_ADDRESS?.toLowerCase();
  await db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('influence:role-management', 0))`);
    const [completed] = await tx.select().from(schema.appSettings).where(eq(schema.appSettings.key, "rbac_bootstrap_completed"));
    if (completed) return;
    const markCompleted = () => tx.insert(schema.appSettings).values({ key: "rbac_bootstrap_completed", value: "true" }).onConflictDoNothing();
    const [role] = await tx.select().from(schema.roles).where(eq(schema.roles.name, "sysop"));
    if (!role) return;
    const [existing] = await tx.select().from(schema.userRoles).where(eq(schema.userRoles.roleId, role.id));
    if (existing) { await markCompleted(); return; }
    if (!address || address === "0x0000000000000000000000000000000000000000") return;
    const owners = await tx.select().from(schema.users).where(sql`lower(${schema.users.walletAddress}) = ${address}`);
    if (owners.length !== 1) return;
    const [service] = await tx.select().from(schema.servicePrincipals).where(eq(schema.servicePrincipals.userId, owners[0]!.id));
    if (service) return;
    await tx.insert(schema.userRoles).values({ userId: owners[0]!.id, roleId: role.id, grantedBy: "system" });
    await markCompleted();
  });
}
