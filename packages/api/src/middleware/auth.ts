import { getPermissionsForUser } from "../db/rbac.js";
/**
 * Authentication middleware for the Influence Game API.
 *
 * Three layers:
 * 1. JWT session validation — checks Authorization: Bearer <jwt>
 * 2. Privy token verification — used during login to validate Privy access tokens
 * 3. RBAC permission / role gates — checks JWT-embedded roles & permissions
 */

import { createMiddleware } from "hono/factory";
import { PrivyClient } from "@privy-io/server-auth";
import { SignJWT, jwtVerify } from "jose";
import type { DrizzleDB } from "../db/index.js";
import {
  currentLegalAcceptanceVersions,
  hasCurrentLegalAcceptanceVersions,
  projectCurrentLegalAcceptance,
  type LegalAcceptanceVersions,
} from "../services/legal-acceptance.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AuthUser {
  id: string;
  walletAddress: string | null;
  displayName: string | null;
}

export interface AuthContextUser extends AuthUser {
  publicId: string;
  handle: string | null;
  createdAt: string;
}

function projectAuthUser(user: AuthContextUser): AuthUser {
  return {
    id: user.id,
    walletAddress: user.walletAddress,
    displayName: user.displayName,
  };
}

function projectAuthContextUser(user: AuthContextUser): AuthContextUser {
  return {
    id: user.id,
    publicId: user.publicId,
    handle: user.handle,
    walletAddress: user.walletAddress,
    displayName: user.displayName,
    createdAt: user.createdAt,
  };
}

// Hono variable typing
export type AuthEnv = {
  Variables: {
    user: AuthUser;
    authContextUser: AuthContextUser;
    db: DrizzleDB;
    userRoles: string[];
    userPermissions: string[];
  };
};

export const DEPLOYMENT_CONTROL_AUDIENCE = "influence-deployment-control";
export const DEPLOYMENT_CONTROL_SUBJECT = "influence-release-controller";
export const DEPLOYMENT_CONTROL_PERMISSION = "manage_deployment_admission";
export const MIN_DEPLOYMENT_CONTROL_LEASE_TOKEN_SECONDS = 5 * 60 * 60;
const DEPLOYMENT_CONTROL_TOKEN_TYPE = "service";

export type DeploymentControlAuthEnv = {
  Variables: {
    deploymentController: {
      subject: typeof DEPLOYMENT_CONTROL_SUBJECT;
      audience: typeof DEPLOYMENT_CONTROL_AUDIENCE;
      permission: typeof DEPLOYMENT_CONTROL_PERMISSION;
      expiresAt: number;
    };
  };
};

// ---------------------------------------------------------------------------
// Privy client (singleton)
// ---------------------------------------------------------------------------

let _privyClient: PrivyClient | null = null;

function getPrivyClient(): PrivyClient {
  if (!_privyClient) {
    const appId = process.env.PRIVY_APP_ID;
    const appSecret = process.env.PRIVY_APP_SECRET;
    if (!appId || !appSecret) {
      throw new Error("PRIVY_APP_ID and PRIVY_APP_SECRET must be set");
    }
    _privyClient = new PrivyClient(appId, appSecret);
  }
  return _privyClient;
}

// ---------------------------------------------------------------------------
// JWT helpers
// ---------------------------------------------------------------------------

function getJwtSecret(): Uint8Array {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("JWT_SECRET must be set");
  }
  return new TextEncoder().encode(secret);
}

export interface SessionTokenOptions {
  roles?: string[];
  permissions?: string[];
  legalAcceptance?: LegalAcceptanceVersions | null;
  /** Original interactive authentication timestamp (epoch seconds). Preserved across refreshes. */
  authenticatedAt?: number;
}

/** Create a signed JWT session token for a user. */
export async function createSessionToken(
  userId: string,
  options?: SessionTokenOptions,
): Promise<string> {
  // Direct callers are predominantly tests and local utilities. Production
  // issuance always supplies an explicit accepted or pending legal claim.
  const legalAcceptance = options?.legalAcceptance === undefined
    ? currentLegalAcceptanceVersions()
    : options.legalAcceptance;
  const authTime = Math.floor(options?.authenticatedAt ?? Date.now() / 1000);
  return new SignJWT({
    sub: userId,
    roles: options?.roles ?? [],
    perms: options?.permissions ?? [],
    legal: legalAcceptance,
    auth_time: authTime,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("7d")
    .setIssuer("influence-api")
    .sign(getJwtSecret());
}

export interface SessionPayload {
  issuedAt: number;
  authenticatedAt: number;
  userId: string;
  roles: string[];
  permissions: string[];
  legalAcceptance: LegalAcceptanceVersions | null;
}

/** Verify and decode a session JWT. Returns user ID, roles, and permissions or null. */
export async function verifySessionToken(
  token: string,
): Promise<SessionPayload | null> {
  try {
    const { payload } = await jwtVerify(token, getJwtSecret(), {
      issuer: "influence-api",
      algorithms: ["HS256"],
    });
    if (payload.token_type === DEPLOYMENT_CONTROL_TOKEN_TYPE || payload.token_type === "championship_service") return null;
    const userId = payload.sub as string | undefined;
    if (typeof userId !== "string" || !userId) return null;
    for (const claim of [payload.roles, payload.perms]) {
      if (claim !== undefined && (!Array.isArray(claim) || !claim.every(value => typeof value === "string"))) return null;
    }
    const legal = payload.legal;
    const legalRecord = legal && typeof legal === "object"
      ? legal as Record<string, unknown>
      : null;
    const legalAcceptance = legalRecord
      && typeof legalRecord.termsVersion === "string"
      && typeof legalRecord.privacyVersion === "string"
      ? {
        termsVersion: legalRecord.termsVersion,
        privacyVersion: legalRecord.privacyVersion,
      }
      : null;
    const issuedAt = typeof payload.iat === "number" ? payload.iat : 0;
    const authenticatedAt = typeof payload.auth_time === "number"
      ? payload.auth_time
      : issuedAt;
    return {
      userId,
      issuedAt,
      authenticatedAt,
      roles: (payload.roles as string[] | undefined) ?? [],
      permissions: (payload.perms as string[] | undefined) ?? [],
      legalAcceptance,
    };
  } catch {
    return null;
  }
}

/** Mint a scoped non-human release-controller token for host-only use. */
export async function createDeploymentControlToken(
  expiresIn: string | number = "90d",
): Promise<string> {
  return new SignJWT({
    token_type: DEPLOYMENT_CONTROL_TOKEN_TYPE,
    perms: [DEPLOYMENT_CONTROL_PERMISSION],
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .setIssuer("influence-api")
    .setAudience(DEPLOYMENT_CONTROL_AUDIENCE)
    .setSubject(DEPLOYMENT_CONTROL_SUBJECT)
    .sign(getJwtSecret());
}

export async function verifyDeploymentControlToken(token: string): Promise<{
  subject: typeof DEPLOYMENT_CONTROL_SUBJECT;
  audience: typeof DEPLOYMENT_CONTROL_AUDIENCE;
  permission: typeof DEPLOYMENT_CONTROL_PERMISSION;
  expiresAt: number;
} | null> {
  try {
    const { payload, protectedHeader } = await jwtVerify(token, getJwtSecret(), {
      issuer: "influence-api",
      audience: DEPLOYMENT_CONTROL_AUDIENCE,
    });
    const permissions = payload.perms;
    if (
      protectedHeader.typ !== "JWT"
      || payload.token_type !== DEPLOYMENT_CONTROL_TOKEN_TYPE
      || payload.sub !== DEPLOYMENT_CONTROL_SUBJECT
      || typeof payload.exp !== "number"
      || !Array.isArray(permissions)
      || permissions.length !== 1
      || permissions[0] !== DEPLOYMENT_CONTROL_PERMISSION
    ) {
      return null;
    }
    return {
      subject: DEPLOYMENT_CONTROL_SUBJECT,
      audience: DEPLOYMENT_CONTROL_AUDIENCE,
      permission: DEPLOYMENT_CONTROL_PERMISSION,
      expiresAt: payload.exp,
    };
  } catch {
    return null;
  }
}

/** Authenticate only the audience-scoped non-human production controller. */
export function requireDeploymentControlAuth() {
  return createMiddleware<DeploymentControlAuthEnv>(async (c, next) => {
    const authHeader = c.req.header("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return c.json({ error: "Deployment controller authentication required" }, 401);
    }
    const principal = await verifyDeploymentControlToken(authHeader.slice(7));
    if (!principal) {
      return c.json({ error: "Invalid deployment controller token" }, 401);
    }
    c.set("deploymentController", principal);
    await next();
  });
}

// ---------------------------------------------------------------------------
// Privy verification
// ---------------------------------------------------------------------------

/** Verify a Privy access token. Returns the Privy user ID or null. */
export async function verifyPrivyToken(
  token: string,
): Promise<string | null> {
  try {
    const privy = getPrivyClient();
    const claims = await privy.verifyAuthToken(token);
    return claims.userId;
  } catch (err) {
    console.error("[auth] Privy token verification failed:", err);
    return null;
  }
}

/** Get the Privy user record by Privy user ID. */
export async function getPrivyUser(privyUserId: string) {
  const privy = getPrivyClient();
  return privy.getUser(privyUserId);
}

// ---------------------------------------------------------------------------
// Middleware: require authenticated session
// ---------------------------------------------------------------------------

export type AuthenticatedHumanSessionResult =
  | {
      ok: true;
      user: AuthContextUser;
      session: NonNullable<Awaited<ReturnType<typeof verifySessionToken>>>;
    }
  | {
      ok: false;
      status: 401 | 403;
      error: string;
      code?: string;
    };

/**
 * Validate a Bearer JWT against the database with the same eligibility checks
 * as `requireAuth` (valid token, existing non-deleted non-banned user, not a
 * service principal, and current legal acceptance).
 */
export async function validateAuthenticatedHumanSession(
  db: DrizzleDB,
  token: string,
  options: { allowPendingLegalAcceptance?: boolean } = {},
): Promise<AuthenticatedHumanSessionResult> {
  const session = await verifySessionToken(token);
  if (!session) {
    return { ok: false, status: 401, error: "Invalid or expired session" };
  }

  const { schema } = await import("../db/index.js");
  const { eq } = await import("drizzle-orm");

  const user = (await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.id, session.userId)))[0];

  if (!user || user.deletedAt || user.bannedAt) {
    return { ok: false, status: 401, error: "User not found" };
  }

  const [service] = await db.select().from(schema.servicePrincipals).where(eq(schema.servicePrincipals.userId, user.id));
  if (service || user.walletAddress?.toLowerCase() === "0x0000000000000000000000000000000000000000") {
    return { ok: false, status: 403, error: "Service tokens are restricted to queue automation" };
  }

  if (
    !options.allowPendingLegalAcceptance
    && !hasCurrentLegalAcceptanceVersions(session.legalAcceptance)
  ) {
    const legal = await projectCurrentLegalAcceptance(db, user.id);
    if (!legal.accepted) {
      return {
        ok: false,
        status: 403,
        error: "Current Terms and Privacy Policy acceptance is required",
        code: "LEGAL_ACCEPTANCE_REQUIRED",
      };
    }
  }

  return {
    ok: true,
    user: {
      id: user.id,
      publicId: user.publicId,
      handle: user.handle,
      walletAddress: user.walletAddress,
      displayName: user.displayName,
      createdAt: user.createdAt,
    },
    session,
  };
}

/**
 * Hono middleware that requires a valid JWT session token.
 * Sets `c.get("user")` with the authenticated user record,
 * plus `c.get("userRoles")` and `c.get("userPermissions")` from JWT.
 */
export function requireAuth(
  db: DrizzleDB,
  options: { allowPendingLegalAcceptance?: boolean } = {},
) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const authHeader = c.req.header("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return c.json({ error: "Authentication required" }, 401);
    }

    const validated = await validateAuthenticatedHumanSession(db, authHeader.slice(7), options);
    if (!validated.ok) {
      return c.json(
        validated.code ? { error: validated.error, code: validated.code } : { error: validated.error },
        validated.status,
      );
    }

    c.set("user", projectAuthUser(validated.user));
    c.set("authContextUser", projectAuthContextUser(validated.user));
    const current = await getPermissionsForUser(db, validated.user.id);
    c.set("userRoles", current.roles);
    c.set("userPermissions", current.permissions);

    await next();
  });
}

/**
 * Authenticate an operational service account without applying the human
 * Terms/Privacy acceptance policy. Service routes must chain an explicit,
 * narrowly scoped permission middleware after this middleware.
 */
export function requireServiceAuth(db: DrizzleDB, permission = "schedule_free_game") {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const header = c.req.header("Authorization");
    const session = header?.startsWith("Bearer ") ? await verifySessionToken(header.slice(7)) : null;
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const { schema } = await import("../db/index.js");
    const { eq } = await import("drizzle-orm");
    const [user] = await db.select().from(schema.users).where(eq(schema.users.id, session.userId));
    if (!user || user.deletedAt || user.bannedAt) return c.json({ error: "User not found" }, 401);
    const [service] = await db.select().from(schema.servicePrincipals).where(eq(schema.servicePrincipals.userId, user.id));
    if (service) {
      if (!service.enabled || !session.permissions.includes(permission)) return c.json({ error: "Insufficient permissions" }, 403);
      c.set("user", projectAuthUser(user));
      c.set("authContextUser", projectAuthContextUser(user));
      c.set("userRoles", []);
      c.set("userPermissions", [permission]);
      await next();
      return;
    }
    // Human operators continue through normal account authentication/legal checks.
    return requireAuth(db)(c, next);
  });
}

// ---------------------------------------------------------------------------
// Middleware: require permission (must be chained after requireAuth)
// ---------------------------------------------------------------------------

/**
 * Hono middleware that requires the user to have at least one of the
 * specified permissions. Returns 403 if none match.
 */
export function requirePermission(...names: string[]) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const userPerms = c.get("userPermissions");
    if (!userPerms || !names.some((n) => userPerms.includes(n))) {
      return c.json({ error: "Insufficient permissions" }, 403);
    }
    await next();
  });
}

// ---------------------------------------------------------------------------
// Middleware: require role (must be chained after requireAuth)
// ---------------------------------------------------------------------------

/**
 * Hono middleware that requires the user to have at least one of the
 * specified roles. Returns 403 if none match.
 */
export function requireRole(...names: string[]) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const userRoles = c.get("userRoles");
    if (!userRoles || !names.some((n) => userRoles.includes(n))) {
      return c.json({ error: "Insufficient role" }, 403);
    }
    await next();
  });
}

// ---------------------------------------------------------------------------
// Middleware: require admin (DEPRECATED — use requirePermission instead)
// ---------------------------------------------------------------------------

/**
 * @deprecated Use requirePermission('create_game', ...) instead.
 * Kept temporarily for backward compatibility during migration.
 */
export function requireAdmin() {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const user = c.get("user");
    if (!user) {
      return c.json({ error: "Authentication required" }, 401);
    }

    // Check RBAC permissions first
    const userPerms = c.get("userPermissions");
    if (userPerms && userPerms.length > 0) {
      // User has RBAC roles — check for admin-level permissions
      if (userPerms.includes("view_admin") || userPerms.includes("manage_roles")) {
        await next();
        return;
      }
    }

    return c.json({ error: "Admin access required" }, 403);
  });
}

// ---------------------------------------------------------------------------
// Middleware: optional auth (attaches user if token present, doesn't block)
// ---------------------------------------------------------------------------

/**
 * Hono middleware that optionally authenticates the user.
 * If a valid Bearer token is present, sets `c.get("user")`.
 * If not, continues without setting user.
 */
export function optionalAuth(db: DrizzleDB) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const authHeader = c.req.header("Authorization");
    if (authHeader?.startsWith("Bearer ")) {
      const token = authHeader.slice(7);
      const session = await verifySessionToken(token);
      if (session) {
        const { schema } = await import("../db/index.js");
        const { eq } = await import("drizzle-orm");

        const legalAccepted = hasCurrentLegalAcceptanceVersions(
          session.legalAcceptance,
        ) || (await projectCurrentLegalAcceptance(db, session.userId)).accepted;
        const user = legalAccepted ? (await db
          .select()
          .from(schema.users)
          .where(eq(schema.users.id, session.userId)))[0] : null;

        const [service] = user ? await db.select().from(schema.servicePrincipals).where(eq(schema.servicePrincipals.userId, user.id)) : [];
        if (user && !user.deletedAt && !user.bannedAt && !service && user.walletAddress?.toLowerCase() !== "0x0000000000000000000000000000000000000000") {
          c.set("user", projectAuthUser(user));
          const current = await getPermissionsForUser(db, user.id);
          c.set("userRoles", current.roles);
          c.set("userPermissions", current.permissions);
        }
      }
    }

    await next();
  });
}
