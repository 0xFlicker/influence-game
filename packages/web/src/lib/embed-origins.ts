export const EMBED_ALLOWED_HOST_ORIGINS = [
  "https://www.flick.ing",
  "https://flick.ing",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
] as const;

export const X_PLAYER_CARD_FRAME_ANCESTORS = [
  "https://x.com",
  "https://*.x.com",
  "https://twitter.com",
  "https://*.twitter.com",
] as const;

/**
 * Parse strictly validated extra frame-ancestor / postMessage origins from an
 * optional env var (comma- or whitespace-separated). Only exact `https://`
 * origins or local `http://localhost(:port)` / `http://127.0.0.1(:port)`
 * origins are accepted; wildcards, paths, query strings, and CSP separators
 * are ignored.
 */
export function parseExtraEmbedOrigins(raw?: string | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>(EMBED_ALLOWED_HOST_ORIGINS);
  const extras: string[] = [];
  for (const token of raw.split(/[\s,]+/)) {
    const trimmed = token.trim();
    if (!trimmed || /[;'"\r\n*]/.test(trimmed)) continue;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      continue;
    }
    if (parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password) continue;
    const isHttps = parsed.protocol === "https:";
    const isLocalHttp =
      parsed.protocol === "http:"
      && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
    if (!isHttps && !isLocalHttp) continue;
    if (seen.has(parsed.origin)) continue;
    seen.add(parsed.origin);
    extras.push(parsed.origin);
  }
  return extras;
}

export function allowedEmbedHostOrigins(extraOriginsRaw?: string | null): string[] {
  return [...EMBED_ALLOWED_HOST_ORIGINS, ...parseExtraEmbedOrigins(extraOriginsRaw)];
}

export function buildEmbedReplayFrameAncestorsCsp(extraOriginsRaw?: string | null): string {
  const sources = ["'self'", ...allowedEmbedHostOrigins(extraOriginsRaw)];
  return `frame-ancestors ${sources.join(" ")}`;
}

export function buildLegacyPlayerCardFrameAncestorsCsp(extraOriginsRaw?: string | null): string {
  const sources = [
    "'self'",
    ...X_PLAYER_CARD_FRAME_ANCESTORS,
    ...allowedEmbedHostOrigins(extraOriginsRaw),
  ];
  return `frame-ancestors ${sources.join(" ")}`;
}

/**
 * MCP App hosts sandbox `ui://` frames on ephemeral or opaque (`null`) origins.
 * `/embed/mcp/*` routes are strictly read-only, cookie-free, and omit mutating
 * controls so broad framing is safe while non-embed routes stay locked down.
 */
export function buildMcpEmbedFrameAncestorsCsp(): string {
  return "frame-ancestors *";
}

export function isAllowedEmbedParentOrigin(
  origin: string,
  currentOrigin?: string,
  extraOrigins: readonly string[] = [],
): boolean {
  if (!origin || origin === "null") return false;
  if (currentOrigin && origin === currentOrigin) return true;
  if ((EMBED_ALLOWED_HOST_ORIGINS as readonly string[]).includes(origin)) return true;
  return extraOrigins.includes(origin);
}
