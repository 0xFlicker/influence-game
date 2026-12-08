const PUBLIC_AGENT_ARTWORK_PATH_RE = /^\/api\/public\/agents\/[A-Za-z0-9_-]{1,128}\/art\?/;

export const PUBLIC_AGENT_ARTWORK_WIDTHS = [128, 256, 400, 800, 1200] as const;
export type PublicAgentArtworkWidth = (typeof PUBLIC_AGENT_ARTWORK_WIDTHS)[number];

/**
 * Append an allowlisted width parameter to a canonical `/api/public/agents/:id/art`
 * URL so CloudFront and S3 write-through caches store exact JIT-resized variants.
 */
export function publicAgentArtworkUrlAtWidth(
  url: string,
  width: PublicAgentArtworkWidth,
): string | null {
  if (!PUBLIC_AGENT_ARTWORK_PATH_RE.test(url)) return null;
  const parsed = new URL(url, "https://thehouse.game");
  parsed.searchParams.set("w", String(width));
  return `${parsed.pathname}${parsed.search}`;
}

export function publicAgentArtworkSrcSet(
  url: string | null | undefined,
  widths: readonly PublicAgentArtworkWidth[] = [256, 400, 800],
): string | undefined {
  if (!url || !PUBLIC_AGENT_ARTWORK_PATH_RE.test(url)) return undefined;
  const entries: string[] = [];
  for (const width of widths) {
    const sized = publicAgentArtworkUrlAtWidth(url, width);
    if (sized) entries.push(`${sized} ${width}w`);
  }
  return entries.length > 0 ? entries.join(", ") : undefined;
}
