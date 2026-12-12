import type { PublicPostgameTrailerIndexEntry, ReadyPostgameMediaResponse } from "./api";
import { isOrdinaryGameKind } from "@influence/engine/game-availability";

const GENERIC_TRAILER_TITLES = new Set([
  "house highlights",
  "werewolf at the house",
]);

const GENERIC_TRAILER_DESCRIPTIONS = new Set([
  "a completed influence game, told through the house.",
  "a village of familiar faces. wolves among them. who will you trust?",
]);

const SIGNED_OR_SECRET_QUERY_RE =
  /^(?:x-amz-|signature$|token$|authorization$|credential$|security-token$)/i;

export interface TrailerSeoSubject {
  slug: string;
  gameKind: "influence" | "werewolf";
  gameTitle?: string | null;
  preview: ReadyPostgameMediaResponse["preview"];
}

export interface ResolvedTrailerSeoCopy {
  title: string;
  description: string;
}

export interface TrailerVideoObjectJsonLd {
  "@context": "https://schema.org";
  "@type": "VideoObject";
  name: string;
  description: string;
  thumbnailUrl: [string];
  uploadDate: string;
  duration?: string;
  contentUrl: string;
}

function gameKindLabel(gameKind: "influence" | "werewolf"): string {
  return gameKind === "werewolf" ? "Werewolf" : "Influence";
}

function isGenericTitle(value: string | null | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return !normalized || GENERIC_TRAILER_TITLES.has(normalized);
}

function isGenericDescription(value: string | null | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return !normalized || GENERIC_TRAILER_DESCRIPTIONS.has(normalized);
}

/**
 * Resolves unique, spoiler-safe video title and description copy shared by
 * `/games/[slug]` VideoObject JSON-LD and `/sitemap.xml` `<video:video>`.
 *
 * Historical Influence renders stored a generic `"House Highlights"` title and
 * description on every trailer artifact; substituting the game's saved episode
 * title (or slug) ensures every indexed game trailer is uniquely identifiable.
 */
export function resolveTrailerSeoCopy(subject: TrailerSeoSubject): ResolvedTrailerSeoCopy {
  const kind = gameKindLabel(subject.gameKind);
  const displayTitle = subject.gameTitle?.trim() || subject.slug;
  const rawPreviewTitle = subject.preview.title?.trim() ?? "";
  const baseTitle = isGenericTitle(rawPreviewTitle) ? displayTitle : rawPreviewTitle;
  const title = /\btrailer\b/i.test(baseTitle)
    ? baseTitle
    : `${baseTitle} — ${kind} Trailer`;

  const rawPreviewDescription = subject.preview.description?.trim() ?? "";
  const description = isGenericDescription(rawPreviewDescription)
    ? subject.gameKind === "werewolf"
      ? `Watch the House Highlights trailer for ${displayTitle}, an AI social deduction game of Werewolf at The House.`
      : `Watch the House Highlights trailer for ${displayTitle}, an AI social strategy game of Influence at The House.`
    : rawPreviewDescription;

  return { title, description };
}

/**
 * Formats a positive duration in seconds as a whole-second ISO 8601 duration
 * (`PT20S`, `PT1M5S`, `PT1H2M3S`) for `VideoObject.duration`.
 */
export function formatVideoObjectDuration(durationSeconds: number): string | undefined {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return undefined;
  let totalSeconds = Math.max(1, Math.round(durationSeconds));
  const hours = Math.floor(totalSeconds / 3_600);
  totalSeconds %= 3_600;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const parts = [
    hours > 0 ? `${hours}H` : "",
    minutes > 0 ? `${minutes}M` : "",
    seconds > 0 || (hours === 0 && minutes === 0) ? `${seconds}S` : "",
  ].join("");
  return `PT${parts}`;
}

/**
 * Formats a duration in seconds as an integer in Google Video Sitemap's valid
 * range (`1` to `28800` seconds).
 */
export function formatSitemapVideoDuration(durationSeconds: number): number | null {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return null;
  const rounded = Math.round(durationSeconds);
  if (rounded < 1 || rounded > 28_800) return null;
  return rounded;
}

/** Formats a trailer duration as a compact tabular timestamp (`0:20`, `1:05`). */
export function formatDurationLabel(durationSeconds: number): string | null {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return null;
  let totalSeconds = Math.max(1, Math.round(durationSeconds));
  const hours = Math.floor(totalSeconds / 3_600);
  totalSeconds %= 3_600;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function hasUnsafeUrlParams(url: URL): boolean {
  if (url.username || url.password) return true;
  for (const key of url.searchParams.keys()) {
    if (SIGNED_OR_SECRET_QUERY_RE.test(key)) return true;
  }
  return false;
}

/** Validates an anonymous HTTPS media URL suitable for search sitemaps. */
export function assertPublicHttpsUrl(value: string, field: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid public trailer ${field} URL`);
  }
  if (url.protocol !== "https:" || hasUnsafeUrlParams(url)) {
    throw new Error(`Invalid public trailer ${field} URL`);
  }
  return url.href;
}

/** Validates a public media URL for page-level VideoObject/OpenGraph output. */
export function normalizePublicMediaUrl(
  value: string,
  allowLocalHttp = process.env.NODE_ENV !== "production",
): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (hasUnsafeUrlParams(url)) return null;
  if (url.protocol === "https:") return url.href;
  if (
    allowLocalHttp
    && url.protocol === "http:"
    && (url.hostname === "127.0.0.1" || url.hostname === "localhost")
  ) {
    return url.href;
  }
  return null;
}

/** Escapes text for XML elements (Next.js 16 `resolveSitemap` interpolates fields verbatim). */
export function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Serializes JSON-LD safely for embedding inside `<script type="application/ld+json">`. */
export function serializeJsonLd(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** Builds schema.org `VideoObject` JSON-LD for a completed, public game trailer. */
export function buildTrailerVideoObject(params: {
  slug: string;
  gameKind: "influence" | "werewolf";
  gameTitle?: string | null;
  media: Pick<
    ReadyPostgameMediaResponse,
    "status" | "durationSeconds" | "publishedAt" | "preview" | "video" | "poster"
  >;
}): TrailerVideoObjectJsonLd | null {
  const { media } = params;
  if (media.status !== "ready") return null;
  if (typeof media.publishedAt !== "string" || !Number.isFinite(Date.parse(media.publishedAt))) {
    return null;
  }
  if (!media.video.contentType.startsWith("video/") || !media.poster.contentType.startsWith("image/")) {
    return null;
  }
  const contentUrl = normalizePublicMediaUrl(media.video.url);
  const thumbnailUrl = normalizePublicMediaUrl(media.poster.url);
  if (!contentUrl || !thumbnailUrl) return null;

  const copy = resolveTrailerSeoCopy({
    slug: params.slug,
    gameKind: params.gameKind,
    gameTitle: params.gameTitle,
    preview: media.preview,
  });
  const duration = formatVideoObjectDuration(media.durationSeconds);

  return {
    "@context": "https://schema.org",
    "@type": "VideoObject",
    name: copy.title,
    description: copy.description,
    thumbnailUrl: [thumbnailUrl],
    uploadDate: media.publishedAt,
    ...(duration ? { duration } : {}),
    contentUrl,
  };
}

export function validateSitemapTrailerEntries(
  value: unknown,
): PublicPostgameTrailerIndexEntry[] {
  if (
    !value
    || typeof value !== "object"
    || !("schemaVersion" in value)
    || (value as { schemaVersion?: unknown }).schemaVersion !== 1
    || !("trailers" in value)
    || !Array.isArray(value.trailers)
  ) {
    throw new Error("Invalid public postgame trailer response for sitemap");
  }

  const trailers: PublicPostgameTrailerIndexEntry[] = [];
  for (const raw of value.trailers) {
    const entry = raw as Partial<PublicPostgameTrailerIndexEntry> | null;
    if (typeof entry?.gameKind === "string" && !isOrdinaryGameKind(entry.gameKind)) continue;
    if (
      !entry
      || typeof entry.slug !== "string"
      || !entry.slug.trim()
      || !entry.gameKind
      || typeof entry.gameTitle !== "string"
      || !entry.gameTitle.trim()
      || entry.media?.status !== "ready"
      || typeof entry.media.preview?.title !== "string"
      || !entry.media.preview.title.trim()
      || typeof entry.media.preview?.description !== "string"
      || !entry.media.preview.description.trim()
      || typeof entry.media.publishedAt !== "string"
      || !Number.isFinite(Date.parse(entry.media.publishedAt))
      || formatSitemapVideoDuration(entry.media.durationSeconds) === null
    ) {
      throw new Error("Invalid published trailer metadata for sitemap");
    }
    assertPublicHttpsUrl(entry.media.video.url, "video");
    assertPublicHttpsUrl(entry.media.poster.url, "thumbnail");
    if (
      !entry.media.video.contentType.startsWith("video/")
      || !entry.media.poster.contentType.startsWith("image/")
    ) {
      throw new Error("Invalid published trailer content type for sitemap");
    }
    trailers.push(entry as PublicPostgameTrailerIndexEntry);
  }
  return trailers;
}
