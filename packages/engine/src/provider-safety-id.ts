import { createHash } from "node:crypto";

/**
 * Shared provider safety/abuse-attribution identifier rules.
 *
 * Satisfies every supported provider's strictest constraints simultaneously:
 * - Google Interactions `labels.safety_identifier`: <= 63 chars, `[a-z0-9_-]`
 * - Meta Model API `safety_identifier`: <= 64 chars
 * - OpenAI `safety_identifier`: <= 128 chars
 * - Anthropic `metadata.user_id`: <= 512 chars
 * - xAI `safety_identifier`: opaque non-PII string
 */
export const PROVIDER_SAFETY_ID_PATTERN = /^[a-z0-9_-]{1,63}$/;

export function normalizeProviderSafetyId(
  value: string | null | undefined,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || !PROVIDER_SAFETY_ID_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Derive a stable, non-PII, provider-safe identifier for a game.
 *
 * Standard lowercase UUID game IDs map directly to `g_<gameId>` (38 chars)
 * so provider abuse notices correlate 1:1 with `games.id`. Non-conforming
 * synthetic IDs fall back to a deterministic 32-hex SHA-256 prefix (`g_<hex>`).
 */
export function gameSafetyIdentifier(gameId: string): string {
  const trimmed = gameId.trim();
  const direct = `g_${trimmed.toLowerCase()}`;
  if (trimmed.length > 0 && PROVIDER_SAFETY_ID_PATTERN.test(direct)) {
    return direct;
  }
  const digest = createHash("sha256")
    .update(`game-safety-id:v1:${trimmed}`)
    .digest("hex")
    .slice(0, 32);
  return `g_${digest}`;
}
