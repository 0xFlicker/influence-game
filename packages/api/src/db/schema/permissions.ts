import { sql } from "drizzle-orm";
import { pgTable, text, integer, primaryKey, boolean, check } from "drizzle-orm/pg-core";
import { users } from "./accounts.js";

// ---------------------------------------------------------------------------
// RBAC — Permissions
// ---------------------------------------------------------------------------

export const permissions = pgTable("permissions", {
  id: text("id").primaryKey(), // UUID
  name: text("name").notNull().unique(),
  description: text("description"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
});

// ---------------------------------------------------------------------------
// RBAC — Roles
// ---------------------------------------------------------------------------

export const roles = pgTable("roles", {
  id: text("id").primaryKey(), // UUID
  name: text("name").notNull().unique(),
  description: text("description"),
  isSystem: integer("is_system").notNull().default(0),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
});

// ---------------------------------------------------------------------------
// RBAC — Role ↔ Permission mapping
// ---------------------------------------------------------------------------

export const rolePermissions = pgTable("role_permissions", {
  roleId: text("role_id")
    .notNull()
    .references(() => roles.id, { onDelete: "cascade" }),
  permissionId: text("permission_id")
    .notNull()
    .references(() => permissions.id, { onDelete: "cascade" }),
}, (table) => [
  primaryKey({ columns: [table.roleId, table.permissionId] }),
]);

// Role authority belongs to an Influence account, independently of credentials.
export const userRoles = pgTable("user_roles", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "restrict" }),
  roleId: text("role_id").notNull().references(() => roles.id, { onDelete: "cascade" }),
  grantedBy: text("granted_by"), // Account ID for new grants; legacy attribution preserved.
  grantedAt: text("granted_at").notNull().default(sql`now()::text`),
}, (table) => [primaryKey({ columns: [table.userId, table.roleId] })]);

/** Existing scheduler identities are operational principals, not human RBAC. */
export const servicePrincipals = pgTable("service_principals", {
  userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "restrict" }),
  purpose: text("purpose").notNull().default("free_queue"),
  enabled: boolean("enabled").notNull().default(true),
}, table => [check("service_principals_purpose_check", sql`${table.purpose} IN ('free_queue', 'championship')`)]);
