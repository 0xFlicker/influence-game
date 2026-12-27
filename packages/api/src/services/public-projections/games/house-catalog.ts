import { isLaunchFormatId } from "@influence/engine";
import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import type { GameStatus, TrackType } from "../../../db/schema.js";
import { isValidCanonicalUtcMicrosTimestamp } from "../../game-timestamp-filter.js";
import {
  type ListHouseGamesInput,
  type HouseCatalogGame,
  HouseInspectionError,
  VALID_GAME_STATUSES,
  VALID_TRACK_TYPES,
  VALID_VISIBILITIES,
  normalizeFormatIdFilter,
  parseIsoTimestampFilter,
  type HouseCatalogCursorBinding,
  decodeHouseCatalogCursor,
  houseGameIdentity,
  encodeHouseCatalogCursor,
} from "../../house-game-access.js";
import {
  type PublicCatalogHouseMetadata,
  type PublicGamesCatalogSnapshot,
  compareNullableIsoDesc,
} from "./catalog.js";

function isPublicCatalogHouseMetadata(value: unknown): value is PublicCatalogHouseMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  const validTitle = r.title === null || typeof r.title === "string";
  const validManifest =
    r.formatManifest === null
    || (
      Array.isArray(r.formatManifest)
      && r.formatManifest.every((id) => typeof id === "string" && isLaunchFormatId(id))
    );
  const validModelLabel = r.modelLabel === null || typeof r.modelLabel === "string";
  const validPlayerCount = typeof r.playerCount === "number" && Number.isFinite(r.playerCount);
  const validCreatedAtTs =
    r.createdAtTs === null
    || (typeof r.createdAtTs === "string" && isValidCanonicalUtcMicrosTimestamp(r.createdAtTs));
  return validTitle && validManifest && validModelLabel && validPlayerCount && validCreatedAtTs;
}

function compareUtf8BytesDesc(a: string, b: string): number {
  return Buffer.compare(Buffer.from(b, "utf8"), Buffer.from(a, "utf8"));
}

/**
 * Slices the S3 public games catalog with exact canonical field, filter,
 * ordering, and cursor-pagination parity to `listHouseGames(db, { collection: "public", ... })`.
 *
 * Returns `null` if any catalog entry lacks `houseCatalog` metadata (for example,
 * a pre-deploy snapshot) so callers fall back transparently to PostgreSQL.
 */
export function slicePublicGamesCatalogForHouseList(
  catalog: PublicGamesCatalogSnapshot,
  input: ListHouseGamesInput = {},
  options: { resolvedSeasonId?: string | null; trimmedSeasonId?: string | null } = {},
): {
  schemaVersion: 2;
  collection: "public";
  games: HouseCatalogGame[];
  nextCursor: string | null;
} | null {
  const collection = input.collection ?? "public";
  if (collection !== "public") return null;

  const limit = input.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new HouseInspectionError("invalid_input", "Limit must be between 1 and 100");
  }
  if (input.gameKind !== undefined && !isOrdinaryGameKind(input.gameKind)) {
    throw new HouseInspectionError("invalid_input", "Unsupported gameKind");
  }
  if (input.status !== undefined && !VALID_GAME_STATUSES.has(input.status)) {
    throw new HouseInspectionError("invalid_input", "Unsupported status");
  }
  if (input.trackType !== undefined && !VALID_TRACK_TYPES.has(input.trackType)) {
    throw new HouseInspectionError("invalid_input", "Unsupported trackType");
  }
  if (input.visibility !== undefined && !VALID_VISIBILITIES.has(input.visibility)) {
    throw new HouseInspectionError("invalid_input", "Unsupported visibility");
  }
  if (input.visibility !== undefined && input.visibility !== "public") {
    throw new HouseInspectionError(
      "not_accessible",
      "Non-public visibility filters are not accessible in the public collection",
    );
  }

  const normalizedFormatId =
    input.formatId !== undefined ? normalizeFormatIdFilter(input.formatId) : null;
  const parsedCreatedAfter =
    input.createdAfter !== undefined
      ? parseIsoTimestampFilter(input.createdAfter, "createdAfter")
      : null;
  const parsedCreatedBefore =
    input.createdBefore !== undefined
      ? parseIsoTimestampFilter(input.createdBefore, "createdBefore")
      : null;
  if (
    parsedCreatedAfter !== null
    && parsedCreatedBefore !== null
    && parsedCreatedAfter.epochMicros > parsedCreatedBefore.epochMicros
  ) {
    throw new HouseInspectionError(
      "invalid_input",
      "createdAfter must not be later than createdBefore",
    );
  }
  const normalizedCreatedAfter = parsedCreatedAfter?.isoUtcMicros ?? null;
  const normalizedCreatedBefore = parsedCreatedBefore?.isoUtcMicros ?? null;

  if (input.seasonId !== undefined && input.seasonId.trim().length === 0) {
    throw new HouseInspectionError("invalid_input", "seasonId cannot be blank");
  }

  const trimmedSeasonId = options.trimmedSeasonId ?? null;
  const resolvedSeasonId = options.resolvedSeasonId ?? null;

  const binding: HouseCatalogCursorBinding = {
    collection: "public",
    gameKind: input.gameKind ?? null,
    status: input.status ?? null,
    seasonId: resolvedSeasonId ?? trimmedSeasonId,
    trackType: input.trackType ?? null,
    formatId: normalizedFormatId,
    visibility: input.visibility ?? null,
    createdAfter: normalizedCreatedAfter,
    createdBefore: normalizedCreatedBefore,
  };

  const seek = input.cursor !== undefined ? decodeHouseCatalogCursor(input.cursor, binding) : null;

  if (
    catalog.houseCatalogComplete !== true
    || !catalog.entries.every(
      (entry) =>
        isPublicCatalogHouseMetadata(entry.houseCatalog)
        && VALID_GAME_STATUSES.has(entry.status as GameStatus)
        && VALID_TRACK_TYPES.has(entry.trackType as TrackType),
    )
  ) {
    return null;
  }

  if (input.gameKind === "werewolf" && normalizedFormatId !== null) {
    return { schemaVersion: 2 as const, collection: "public" as const, games: [], nextCursor: null };
  }

  const filtered = catalog.entries.filter((entry) => {
    const meta = entry.houseCatalog!;
    if (!isOrdinaryGameKind(entry.kind)) return false;
    if (input.gameKind && entry.kind !== input.gameKind) return false;
    if (normalizedFormatId) {
      if (entry.kind !== "influence") return false;
      if (!meta.formatManifest || !meta.formatManifest.includes(normalizedFormatId)) return false;
    }
    if (input.status && entry.status !== input.status) return false;
    if (resolvedSeasonId && entry.seasonId !== resolvedSeasonId) return false;
    if (input.trackType && entry.trackType !== input.trackType) return false;
    if (normalizedCreatedAfter !== null) {
      if (meta.createdAtTs === null || meta.createdAtTs < normalizedCreatedAfter) return false;
    }
    if (normalizedCreatedBefore !== null) {
      if (meta.createdAtTs === null || meta.createdAtTs > normalizedCreatedBefore) return false;
    }
    return true;
  });

  const sorted = [...filtered].sort((a, b) => {
    const createdCmp = compareNullableIsoDesc(
      a.houseCatalog!.createdAtTs,
      b.houseCatalog!.createdAtTs,
    );
    if (createdCmp !== 0) return createdCmp;
    return compareUtf8BytesDesc(a.id, b.id);
  });

  const afterSeek = seek
    ? sorted.filter((entry) => {
        const createdCmp = compareNullableIsoDesc(
          entry.houseCatalog!.createdAtTs,
          seek.createdAtTs,
        );
        if (createdCmp !== 0) return createdCmp > 0;
        return compareUtf8BytesDesc(entry.id, seek.id) > 0;
      })
    : sorted;

  const hasMore = afterSeek.length > limit;
  const selected = afterSeek.slice(0, limit);
  const games: HouseCatalogGame[] = selected.map((entry) => {
    const meta = entry.houseCatalog!;
    return {
      ...houseGameIdentity(
        {
          id: entry.id,
          slug: entry.summary.slug,
          gameKind: entry.kind,
          status: entry.status as GameStatus,
          createdAt: entry.rawCreatedAt,
        },
        meta.title,
      ),
      visibility: "public" as const,
      trackType: entry.trackType as TrackType,
      seasonId: entry.seasonId ?? null,
      formatManifest: meta.formatManifest,
      modelLabel: meta.modelLabel,
      playerCount: meta.playerCount,
    };
  });

  const lastEntry = selected.at(-1);
  const nextCursor =
    hasMore && lastEntry
      ? encodeHouseCatalogCursor({
          v: 1,
          createdAtTs: lastEntry.houseCatalog!.createdAtTs,
          id: lastEntry.id,
          ...binding,
        })
      : null;

  return { schemaVersion: 2 as const, collection: "public" as const, games, nextCursor };
}
