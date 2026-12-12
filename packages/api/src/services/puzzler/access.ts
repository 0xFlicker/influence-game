import { and, eq, isNull } from "drizzle-orm";
import { schema, type DrizzleDB } from "../../db";
import { PuzzlerError } from "./journal";

const permission = "manage_competitions";

export function hasPuzzlerAccess(permissions: readonly string[]): boolean {
  return permissions.includes(permission);
}

export async function canAccessPuzzler(db: Pick<DrizzleDB, "select">, userId?: string | null): Promise<boolean> {
  if (!userId) return false;
  // Check account state and the grant in one snapshot, including after a long read.
  const { users, userRoles, rolePermissions, permissions } = schema;
  const [grant] = await db.select({ id: users.id }).from(users)
    .innerJoin(userRoles, eq(userRoles.userId, users.id))
    .innerJoin(rolePermissions, eq(rolePermissions.roleId, userRoles.roleId))
    .innerJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
    .where(and(eq(users.id, userId), isNull(users.bannedAt), isNull(users.deletedAt), eq(permissions.name, permission)))
    .limit(1);
  return !!grant;
}

/** Authorize operator requests and new admissions. Accepted jobs recover under their own leases. */
export async function assertCompetitionOperator(db: Pick<DrizzleDB, "select">, userId: string): Promise<void> {
  if (!await canAccessPuzzler(db, userId)) throw new PuzzlerError("House competition operator access required", 403);
}
