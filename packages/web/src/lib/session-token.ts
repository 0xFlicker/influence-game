/**
 * Client-side inspection of the stored Influence session JWT.
 *
 * This is purely a UI/lifecycle hint (never a security boundary; the API
 * always verifies the JWT signature and database account state).
 */

/** Tolerance for slightly fast client clocks before treating a JWT as locally expired. */
export const SESSION_TOKEN_CLOCK_SKEW_MS = 60_000;
/** Proactively rotate/refresh a valid JWT during bootstrap once within 24 hours of expiry. */
export const SESSION_TOKEN_PROACTIVE_REFRESH_WINDOW_MS = 24 * 60 * 60 * 1000;

export type StoredSessionTokenInspection =
  | { kind: "missing" }
  | { kind: "opaque" }
  | { kind: "malformed" }
  | {
    kind: "valid";
    userId: string;
    expiresAtMs: number;
    shouldProactivelyRefresh: boolean;
  }
  | {
    kind: "expired";
    userId: string;
    expiresAtMs: number;
  };

function decodeBase64UrlUtf8(segment: string): string | null {
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const base64 = normalized + padding;
  try {
    if (typeof atob === "function") {
      const binary = atob(base64);
      const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    }
    if (typeof Buffer !== "undefined") {
      return Buffer.from(base64, "base64").toString("utf8");
    }
    return null;
  } catch {
    return null;
  }
}

export function inspectStoredSessionToken(
  token: string | null | undefined,
  nowMs = Date.now(),
): StoredSessionTokenInspection {
  if (!token) return { kind: "missing" };
  const parts = token.split(".");
  // Preserve compatibility with non-JWT opaque tokens used in test harnesses:
  // treat them as optimistically valid and let the API decide.
  if (parts.length !== 3) return { kind: "opaque" };

  const decoded = decodeBase64UrlUtf8(parts[1] ?? "");
  if (!decoded) return { kind: "malformed" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return { kind: "malformed" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "malformed" };
  }

  const record = parsed as Record<string, unknown>;
  if (
    typeof record.sub !== "string"
    || !record.sub
    || typeof record.exp !== "number"
    || !Number.isFinite(record.exp)
  ) {
    return { kind: "malformed" };
  }

  const expiresAtMs = record.exp * 1000;
  if (expiresAtMs <= nowMs - SESSION_TOKEN_CLOCK_SKEW_MS) {
    return {
      kind: "expired",
      userId: record.sub,
      expiresAtMs,
    };
  }

  return {
    kind: "valid",
    userId: record.sub,
    expiresAtMs,
    shouldProactivelyRefresh:
      expiresAtMs <= nowMs + SESSION_TOKEN_PROACTIVE_REFRESH_WINDOW_MS,
  };
}
