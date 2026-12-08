import { createHash } from "node:crypto";

export const PUBLIC_AGENT_ARTWORK_KINDS = ["portrait", "body", "full-body"] as const;
export type PublicAgentArtworkKind = (typeof PUBLIC_AGENT_ARTWORK_KINDS)[number];

export const PUBLIC_AGENT_ARTWORK_WIDTHS = [128, 256, 400, 800, 1200] as const;
export type PublicAgentArtworkWidth = (typeof PUBLIC_AGENT_ARTWORK_WIDTHS)[number];

export const DEFAULT_PUBLIC_AGENT_ARTWORK_WIDTH: PublicAgentArtworkWidth = 800;

export const PUBLIC_AGENT_ARTWORK_VERSION_PATTERN = /^[0-9a-f]{16}$/;

export const PUBLIC_ARTWORK_CACHE_HEADER = "X-House-Artwork-Cache";
export const PUBLIC_ARTWORK_VERSIONED_CACHE_CONTROL =
  "public, max-age=0, must-revalidate";
export const PUBLIC_ARTWORK_UNVERSIONED_CACHE_CONTROL = "private, no-store";

const ALLOWED_WIDTH_SET = new Set<number>(PUBLIC_AGENT_ARTWORK_WIDTHS);

export function isPublicAgentArtworkKind(value: string | undefined): value is PublicAgentArtworkKind {
  return value === "portrait" || value === "body" || value === "full-body";
}

export function parsePublicArtworkWidth(
  raw: string | undefined,
): PublicAgentArtworkWidth | null {
  if (raw === undefined || raw === "") return DEFAULT_PUBLIC_AGENT_ARTWORK_WIDTH;
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return ALLOWED_WIDTH_SET.has(parsed) ? (parsed as PublicAgentArtworkWidth) : null;
}

export function parsePublicArtworkVersion(
  raw: string | undefined,
): string | null | "invalid" {
  if (raw === undefined || raw === "") return null;
  return PUBLIC_AGENT_ARTWORK_VERSION_PATTERN.test(raw) ? raw : "invalid";
}

export function computePublicArtworkVersion(input: {
  contentRevisionId?: string | null;
  sourceUrl: string | null | undefined;
}): string | null {
  const normalizedSource = input.sourceUrl?.trim();
  if (!normalizedSource) return null;
  return createHash("sha256")
    .update(`${input.contentRevisionId ?? ""}\0${normalizedSource}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

export function computePublicArtworkEtag(
  version: string,
  kind: PublicAgentArtworkKind,
  width: PublicAgentArtworkWidth,
): string {
  return `"art-${version}-${kind}-w${width}"`;
}

export function agentArtworkCachePrefix(agentId: string): string {
  return `agents/art-cache/by-id/${agentId}/`;
}

export function agentArtworkCacheKey(
  agentId: string,
  version: string,
  kind: PublicAgentArtworkKind,
  width: PublicAgentArtworkWidth,
): string {
  const ext = kind === "full-body" ? "webp" : "png";
  return `${agentArtworkCachePrefix(agentId)}${version}/${kind}-w${width}.${ext}`;
}

export function publicAgentImagePointerKey(hash: string): string {
  return `agent-images/public/${hash.toLowerCase()}.json`;
}

export interface PublicPrivatePayloadPointer {
  storage: "private-payload-v1";
  key: string;
  sha256: string;
  byteLength: number;
  storedSha256: string;
  storedByteLength: number;
  codec: "binary" | "json-gzip" | "text-gzip";
}

export function isPublicPrivatePayloadPointer(
  value: unknown,
): value is PublicPrivatePayloadPointer {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  return (
    p.storage === "private-payload-v1"
    && typeof p.key === "string"
    && typeof p.sha256 === "string"
    && typeof p.byteLength === "number"
    && typeof p.storedSha256 === "string"
    && typeof p.storedByteLength === "number"
    && (p.codec === "binary" || p.codec === "json-gzip" || p.codec === "text-gzip")
  );
}

export function isCanonicalPublicAgentFullBodyPath(
  profileHref: string,
  fullBodyImageUrl: string,
): boolean {
  const base = `/api/public${profileHref}/art?kind=full-body`;
  if (fullBodyImageUrl === base) return true;
  if (!fullBodyImageUrl.startsWith(`${base}&v=`)) return false;
  return PUBLIC_AGENT_ARTWORK_VERSION_PATTERN.test(fullBodyImageUrl.slice(base.length + 3));
}
