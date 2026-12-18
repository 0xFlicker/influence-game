import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { schema, type DrizzleDB } from "../db/index.js";
import { sha256StableJson } from "./stable-hash.js";

export const HOUSE_PREVIEW_COOKIE = "house_preview";
export const LEGACY_HOUSE_PREVIEW_COOKIE_PATH = "/api/agent-profiles/anonymous";
export const HOUSE_PREVIEW_COOKIE_PATH = "/api";
export const USER_PROVIDER_SAFETY_ID_PATTERN = /^u_[a-f0-9]{32}$/;

const WIDE_COOKIE_PREFIX = "v2:";
export const HOUSE_PREVIEW_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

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

function unwrapCookieIdentity(raw: string): { identity: string; isWide: boolean } {
  if (raw.startsWith(WIDE_COOKIE_PREFIX) && raw.length > WIDE_COOKIE_PREFIX.length) {
    return { identity: raw.slice(WIDE_COOKIE_PREFIX.length), isWide: true };
  }
  return { identity: raw, isWide: false };
}

function cookieSecurityOptions(c: Context) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production" || new URL(c.req.url).protocol === "https:",
    sameSite: "Lax" as const,
  };
}

export async function readAnonymousVisitorHash(c: Context): Promise<string | null> {
  const secret = process.env.JWT_SECRET?.trim();
  if (!secret) return null;
  const existing = await getSignedCookie(c, secret, HOUSE_PREVIEW_COOKIE);
  const parsed = existing ? unwrapCookieIdentity(existing) : null;
  if (!parsed?.identity) return null;
  return sha256StableJson(parsed.identity);
}

/**
 * Read or issue the signed pre-signup browser cookie (`path: "/api"`).
 *
 * Refreshes the 30-day rolling expiration whenever found so returning visitors
 * get a rolling 30-day preview window. Legacy pre-deployment cookies
 * (unprefixed UUIDs scoped to `/api/agent-profiles/anonymous`) are migrated
 * in-place to `path: "/api"` while preserving the exact same visitorHash and
 * derived safetyId, and the old narrowly scoped cookie is expired.
 */
export async function readOrIssueAnonymousVisitor(c: Context): Promise<{
  identity: string;
  visitorHash: string;
  safetyId: string;
}> {
  const secret = requireSigningSecret();
  const existing = await getSignedCookie(c, secret, HOUSE_PREVIEW_COOKIE);
  const parsed = existing ? unwrapCookieIdentity(existing) : null;
  const identity = parsed?.identity || randomUUID();
  const baseOptions = cookieSecurityOptions(c);
  await setSignedCookie(c, HOUSE_PREVIEW_COOKIE, `${WIDE_COOKIE_PREFIX}${identity}`, secret, {
    ...baseOptions,
    path: HOUSE_PREVIEW_COOKIE_PATH,
    maxAge: HOUSE_PREVIEW_COOKIE_MAX_AGE_SECONDS,
  });
  if (parsed && !parsed.isWide) {
    deleteCookie(c, HOUSE_PREVIEW_COOKIE, {
      ...baseOptions,
      path: LEGACY_HOUSE_PREVIEW_COOKIE_PATH,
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
  const { identity } = unwrapCookieIdentity(existing);
  return deriveAnonymousProviderSafetyId(identity, secret);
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
