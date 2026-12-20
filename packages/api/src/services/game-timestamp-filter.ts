import { sql, type SQL } from "drizzle-orm";
import type { schema } from "../db/index.js";

const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|z|[+-]\d{2}:\d{2}))?$/;

const CANONICAL_UTC_MICROS_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/;

export interface ParsedIsoTimestampFilter {
  /** Canonical UTC timestamp at PostgreSQL microsecond precision (YYYY-MM-DDTHH:MM:SS.uuuuuuZ). */
  isoUtcMicros: string;
  /** Exact UTC microseconds since Unix epoch for lossless bound comparisons. */
  epochMicros: bigint;
}

/**
 * Strictly parse an ISO-8601 date or timestamp filter without JavaScript Date
 * millisecond truncation or calendar rollover (e.g. rejects 2026-02-30).
 * Normalizes to canonical UTC microsecond precision matching PostgreSQL timestamptz.
 */
export function parseStrictIsoTimestampFilter(value: string): ParsedIsoTimestampFilter | null {
  const trimmed = value.trim();
  const match = STRICT_ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hasTime = match[4] !== undefined;
  const hour = hasTime ? Number(match[4]) : 0;
  const minute = hasTime ? Number(match[5]) : 0;
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  const rawFraction = match[7] ?? "";
  const tz = match[8] ?? "Z";

  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  let tzOffsetSeconds = 0n;
  if (tz !== "Z" && tz !== "z") {
    const sign = tz[0] === "-" ? -1n : 1n;
    const tzHour = Number(tz.slice(1, 3));
    const tzMinute = Number(tz.slice(4, 6));
    if (tzHour > 23 || tzMinute > 59) return null;
    tzOffsetSeconds = sign * BigInt(tzHour * 3600 + tzMinute * 60);
  }

  const baseDate = new Date(0);
  baseDate.setUTCFullYear(year, month - 1, day);
  baseDate.setUTCHours(hour, minute, second, 0);
  if (
    !Number.isFinite(baseDate.getTime())
    || baseDate.getUTCFullYear() !== year
    || baseDate.getUTCMonth() !== month - 1
    || baseDate.getUTCDate() !== day
    || baseDate.getUTCHours() !== hour
    || baseDate.getUTCMinutes() !== minute
    || baseDate.getUTCSeconds() !== second
  ) {
    return null;
  }

  const baseSeconds = BigInt(Math.trunc(baseDate.getTime() / 1000));
  const padded9 = rawFraction.padEnd(9, "0");
  const roundedMicros = (BigInt(padded9) + 500n) / 1000n;
  const epochMicros = (baseSeconds - tzOffsetSeconds) * 1_000_000n + roundedMicros;

  const wholeSeconds = epochMicros >= 0n
    ? epochMicros / 1_000_000n
    : (epochMicros - 999_999n) / 1_000_000n;
  const subMicros = Number(epochMicros - wholeSeconds * 1_000_000n);

  const utcDate = new Date(Number(wholeSeconds) * 1000);
  const utcYear = utcDate.getUTCFullYear();
  if (!Number.isFinite(utcDate.getTime()) || utcYear < 1 || utcYear > 9999) {
    return null;
  }

  const isoUtcMicros =
    `${String(utcYear).padStart(4, "0")}-${String(utcDate.getUTCMonth() + 1).padStart(2, "0")}-${String(utcDate.getUTCDate()).padStart(2, "0")}`
    + `T${String(utcDate.getUTCHours()).padStart(2, "0")}:${String(utcDate.getUTCMinutes()).padStart(2, "0")}:${String(utcDate.getUTCSeconds()).padStart(2, "0")}`
    + `.${String(subMicros).padStart(6, "0")}Z`;

  return { isoUtcMicros, epochMicros };
}

/** Validate a canonical UTC microsecond cursor timestamp emitted by PostgreSQL. */
export function isValidCanonicalUtcMicrosTimestamp(value: string): boolean {
  if (!CANONICAL_UTC_MICROS_RE.test(value)) return false;
  const parsed = parseStrictIsoTimestampFilter(value);
  return parsed !== null && parsed.isoUtcMicros === value;
}

/**
 * Safely normalize a games.createdAt text column into timestamptz (NULL for malformed
 * or out-of-range rows outside UTC years 0001..9999 so cursor serialization and
 * canonical four-digit UTC validation always cover the exact same representable range).
 */
export function safeGameCreatedAtTsSql(column: typeof schema.games.createdAt): SQL {
  const parsed = sql`public.public_game_sort_time(
    CASE
      WHEN ${column} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      THEN ${column} || 'T00:00:00Z'
      ELSE ${column}
    END
  )`;
  return sql`CASE
    WHEN ${parsed} >= '0001-01-01T00:00:00Z'::timestamptz
      AND ${parsed} < '10000-01-01T00:00:00Z'::timestamptz
    THEN ${parsed}
    ELSE NULL
  END`;
}

/**
 * Deterministic sort key for games.createdAt that places malformed/undated rows
 * consistently at '-infinity'::timestamptz so cursor pagination never aborts or drifts.
 */
export function gameCreatedAtSortSql(column: typeof schema.games.createdAt): SQL {
  return sql`coalesce(${safeGameCreatedAtTsSql(column)}, '-infinity'::timestamptz)`;
}

/**
 * Select projection for the canonical UTC microsecond cursor value (or NULL for undated rows).
 */
export function gameCreatedAtCursorSelectSql(column: typeof schema.games.createdAt): SQL<string | null> {
  const raw = safeGameCreatedAtTsSql(column);
  return sql<string | null>`CASE WHEN ${raw} IS NULL THEN NULL ELSE to_char(${raw} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END`;
}

/**
 * Keyset seek predicate matching ORDER BY gameCreatedAtSortSql DESC, id COLLATE "C" DESC.
 */
export function gameCreatedAtSeekSql(
  createdAtColumn: typeof schema.games.createdAt,
  idColumn: typeof schema.games.id,
  seek: { createdAtTs: string | null; id: string },
): SQL {
  const sortTs = gameCreatedAtSortSql(createdAtColumn);
  return sql`(${sortTs}, ${idColumn} COLLATE "C") < (coalesce(${seek.createdAtTs}::timestamptz, '-infinity'::timestamptz), ${seek.id} COLLATE "C")`;
}
