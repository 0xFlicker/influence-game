import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { getPublicDisplayName } from "../lib/display-name.js";
import {
  isUuidShapedPublicIdentity,
  normalizePublicPlayerHandle,
  validatePublicPlayerHandle,
} from "../lib/public-player-identity.js";

export const PUBLIC_PLAYER_IDENTIFIER_MAX_LENGTH = 36;
const PUBLIC_PLAYER_IDENTITY_QUERY_CHUNK_SIZE = 500;

export interface PublicPlayerIdentityRef {
  publicId: string;
  handle: string | null;
  displayName: string;
}

export interface ResolvedPublicPlayer {
  internalUserId: string;
  identity: PublicPlayerIdentityRef;
  career: {
    rating: number;
    gamesPlayed: number;
    wins: number;
    peakRating: number;
  };
}

type PublicPlayerIdentityRow = {
  id: string;
  publicId: string;
  handle: string | null;
  walletAddress: string | null;
  displayName: string | null;
};

type ParsedPublicPlayerIdentifier =
  | { kind: "public_id"; value: string }
  | { kind: "handle"; value: string };

export function parsePublicPlayerIdentifier(
  identifier: string,
): ParsedPublicPlayerIdentifier | null {
  if (
    identifier.length < 1
    || identifier.length > PUBLIC_PLAYER_IDENTIFIER_MAX_LENGTH
  ) {
    return null;
  }
  if (isUuidShapedPublicIdentity(identifier)) {
    return { kind: "public_id", value: identifier };
  }

  const normalized = normalizePublicPlayerHandle(identifier);
  const validation = validatePublicPlayerHandle(normalized);
  return validation.ok
    ? { kind: "handle", value: validation.handle }
    : null;
}

export async function resolvePublicPlayer(
  db: Pick<DrizzleDB, "select">,
  identifier: string,
): Promise<ResolvedPublicPlayer | null> {
  const parsed = parsePublicPlayerIdentifier(identifier);
  if (!parsed) return null;

  const row = (await db.select({
    id: schema.users.id,
    deletedAt: schema.users.deletedAt,
    bannedAt: schema.users.bannedAt,
    publicId: schema.users.publicId,
    handle: schema.users.handle,
    walletAddress: schema.users.walletAddress,
    displayName: schema.users.displayName,
    rating: schema.users.rating,
    gamesPlayed: schema.users.gamesPlayed,
    gamesWon: schema.users.gamesWon,
    peakRating: schema.users.peakRating,
  }).from(schema.users).where(
    parsed.kind === "public_id"
      ? eq(schema.users.publicId, parsed.value)
      : eq(schema.users.handle, parsed.value),
  ).limit(1))[0];

  if (!row || row.deletedAt || row.bannedAt || isImportedSyntheticPlayer(row.walletAddress)) return null;
  return {
    internalUserId: row.id,
    identity: {
      publicId: row.publicId,
      handle: row.handle,
      displayName: publicPlayerDisplayName(row),
    },
    career: {
      rating: row.rating,
      gamesPlayed: row.gamesPlayed,
      wins: row.gamesWon,
      peakRating: row.peakRating,
    },
  };
}

export async function findPublicPlayersByDisplayName(db: DrizzleDB, name: string) {
  const u = schema.users;
  const rows = await db.select({
    id: u.id, publicId: u.publicId, handle: u.handle, walletAddress: u.walletAddress, displayName: u.displayName,
  }).from(u).where(and(
    isNull(u.deletedAt),
    isNull(u.bannedAt),
    sql`lower(btrim(${u.displayName})) = lower(${name})`,
  )).orderBy(u.publicId).limit(6);
  return rows.flatMap(row => {
    const identity = publicPlayerLinkIdentity(row);
    return identity ? [identity] : [];
  });
}

/**
 * Resolves internal user IDs to safe public identities in bounded queries.
 *
 * Internal IDs remain Map keys for caller-side joins and never become part of
 * a serialized response. Imported users and accounts without a safe public
 * display name are deliberately omitted so callers render their snapshot copy
 * as plain text.
 */
export async function getPublicPlayerIdentityMap(
  db: Pick<DrizzleDB, "select">,
  internalUserIds: readonly string[],
): Promise<Map<string, PublicPlayerIdentityRef>> {
  const uniqueIds = [...new Set(internalUserIds.filter(Boolean))];
  if (uniqueIds.length === 0) return new Map();
  const chunks: string[][] = [];
  for (
    let start = 0;
    start < uniqueIds.length;
    start += PUBLIC_PLAYER_IDENTITY_QUERY_CHUNK_SIZE
  ) {
    chunks.push(uniqueIds.slice(start, start + PUBLIC_PLAYER_IDENTITY_QUERY_CHUNK_SIZE));
  }
  const rows: PublicPlayerIdentityRow[] = [];
  for (const ids of chunks) {
    rows.push(...await db.select({
      id: schema.users.id,
      publicId: schema.users.publicId,
      handle: schema.users.handle,
      walletAddress: schema.users.walletAddress,
      displayName: schema.users.displayName,
    }).from(schema.users).where(and(inArray(schema.users.id, ids), isNull(schema.users.deletedAt), isNull(schema.users.bannedAt))));
  }

  const identities = new Map<string, PublicPlayerIdentityRef>();
  for (const row of rows) {
    const identity = publicPlayerLinkIdentity(row);
    if (identity) identities.set(row.id, identity);
  }
  return identities;
}

/**
 * Imported simulation users are currently identified by their synthetic
 * `wallet_address` prefix. Keep that private truth source centralized so a
 * future import marker replaces one policy seam instead of many public reads.
 */
export function isImportedSyntheticPlayer(
  walletAddress: string | null | undefined,
): boolean {
  return walletAddress?.toLowerCase().startsWith("imported-") ?? false;
}

export function publicPlayerDisplayName(input: {
  displayName: string | null | undefined;
  walletAddress: string | null | undefined;
}): string {
  const displayName = getPublicDisplayName(input);
  if (isWalletAddress(displayName) || isWalletPlaceholder(displayName)) {
    return "Anonymous";
  }
  return displayName;
}

export function publicPlayerLinkIdentity(
  input: PublicPlayerIdentityRow,
): PublicPlayerIdentityRef | null {
  if (isImportedSyntheticPlayer(input.walletAddress)) return null;
  const displayName = publicPlayerDisplayName(input);
  if (displayName === "Anonymous") return null;
  return {
    publicId: input.publicId,
    handle: input.handle,
    displayName,
  };
}

function isWalletAddress(value: string): boolean {
  return /^0x[0-9a-f]{40}$/i.test(value);
}

function isWalletPlaceholder(value: string): boolean {
  return /^0x[0-9a-f]{4}\.\.\.[0-9a-f]{4}$/i.test(value);
}
