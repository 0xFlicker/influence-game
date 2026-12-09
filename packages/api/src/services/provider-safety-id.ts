import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { getSignedCookie, setSignedCookie } from "hono/cookie";
import { schema, type DrizzleDB } from "../db/index.js";
import { sha256StableJson } from "./stable-hash.js";

export const HOUSE_PREVIEW_COOKIE = "house_preview";
export const USER_PROVIDER_SAFETY_ID_PATTERN = /^u_[a-f0-9]{32}$/;

const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

export function isValidUserProviderSafetyId(value: unknown): value is string {
  return typeof value === "string" && USER_PROVIDER_SAFETY_ID_PATTERN.test(value);
}

export function generateUserProviderSafetyId(): string {
  return `u_${randomBytes(16).toString("hex")}`;
}

export function deriveAnonymousProviderSafetyId(cookieIdentity: string, secret: string): string {
  const digest = createHmac("sha256", secret)
    .update(`provider-safety-id:v1:${cookieIdentity}`)
    .digest("hex")
    .slice(0, 32);
  return `u_${digest}`;
}

function requireSigningSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET must be set");
  return secret;
}

/**
 * Read or issue the signed pre-signup browser cookie (`path: "/api"`).
 *
 * Widening the cookie path to `/api` lets the same server-issued opaque ID
 * cover anonymous House preview requests and then be adopted onto the new
 * account row when the browser completes signup.
 */
export async function readOrIssueAnonymousVisitor(c: Context): Promise<{
  identity: string;
  visitorHash: string;
  safetyId: string;
}> {
  const secret = requireSigningSecret();
  const existing = await getSignedCookie(c, secret, HOUSE_PREVIEW_COOKIE);
  const identity = existing || randomUUID();
  if (!existing) {
    await setSignedCookie(c, HOUSE_PREVIEW_COOKIE, identity, secret, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production" || new URL(c.req.url).protocol === "https:",
      sameSite: "Lax",
      path: "/api",
      maxAge: COOKIE_MAX_AGE_SECONDS,
    });
  }
  return {
    identity,
    visitorHash: sha256StableJson(identity),
    safetyId: deriveAnonymousProviderSafetyId(identity, secret),
  };
}

/**
 * Read-only lookup of a pre-signup safety ID from the signed browser cookie.
 * Never sets a cookie or throws if the signing secret is unavailable.
 */
export async function readAnonymousProviderSafetyIdCookie(c: Context): Promise<string | undefined> {
  const secret = process.env.JWT_SECRET;
  if (!secret) return undefined;
  const existing = await getSignedCookie(c, secret, HOUSE_PREVIEW_COOKIE);
  if (!existing) return undefined;
  return deriveAnonymousProviderSafetyId(existing, secret);
}

export async function resolveUserProviderSafetyId(
  db: Pick<DrizzleDB, "select">,
  userId: string,
): Promise<string | undefined> {
  const [row] = await db
    .select({ providerSafetyId: schema.users.providerSafetyId })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return isValidUserProviderSafetyId(row?.providerSafetyId)
    ? row.providerSafetyId
    : undefined;
}
