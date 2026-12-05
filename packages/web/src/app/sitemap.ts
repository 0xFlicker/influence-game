import type { MetadataRoute } from "next";
import { enabledGameKinds } from "@influence/engine/game-availability";
import { gameTrailerHref } from "@/lib/game-links";
import { getServerPublicPostgameTrailers, serverApiFetch } from "@/lib/server-api";
import type { PublicPostgameTrailerIndexResponse } from "@/lib/api";
import { getAllPosts } from "@/lib/updates";

const ORIGIN = "https://thehouse.game";

// Seasons are created after deployment, so the sitemap must read them at request time.
export const dynamic = "force-dynamic";

function xmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;").replace(/'/g, "&apos;");
}

function publicUrl(value: string, field: string): string {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error(`Invalid public trailer ${field} URL`); }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error(`Invalid public trailer ${field} URL`);
  }
  return url.href;
}

function validateTrailerIndex(value: PublicPostgameTrailerIndexResponse): PublicPostgameTrailerIndexResponse["trailers"] {
  if (!value || value.schemaVersion !== 1 || !Array.isArray(value.trailers)) {
    throw new Error("Invalid public postgame trailer response for sitemap");
  }
  return value.trailers.map((entry) => {
    if (!entry || typeof entry.slug !== "string" || !entry.slug.trim() || entry.media?.status !== "ready"
      || typeof entry.media.preview.title !== "string" || !entry.media.preview.title.trim()
      || typeof entry.media.preview.description !== "string" || !entry.media.preview.description.trim()
      || typeof entry.media.publishedAt !== "string" || !Number.isFinite(Date.parse(entry.media.publishedAt))
      || !Number.isFinite(entry.media.durationSeconds) || entry.media.durationSeconds < 1 || entry.media.durationSeconds > 28_800) {
      throw new Error("Invalid published trailer metadata for sitemap");
    }
    publicUrl(entry.media.video.url, "video");
    publicUrl(entry.media.poster.url, "thumbnail");
    if (!entry.media.video.contentType.startsWith("video/") || !entry.media.poster.contentType.startsWith("image/")) {
      throw new Error("Invalid published trailer content type for sitemap");
    }
    return entry;
  });
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const [data, trailerData] = await Promise.all([
    serverApiFetch<unknown>("/api/seasons", { cache: "no-store", credentials: "omit" }),
    getServerPublicPostgameTrailers(),
  ]);
  if (!data || typeof data !== "object" || !("seasons" in data) || !Array.isArray(data.seasons)) {
    throw new Error("Invalid public seasons response for sitemap");
  }
  const seasons = data.seasons.map((season: unknown) => {
    if (!season || typeof season !== "object" || !("slug" in season) || typeof season.slug !== "string" || !season.slug.trim()) {
      throw new Error("Invalid public season slug for sitemap");
    }
    return encodeURIComponent(season.slug);
  });
  const trailerEntries = validateTrailerIndex(trailerData).map(({ slug, media }) => ({
    url: `${ORIGIN}${gameTrailerHref(slug)}`,
    videos: [{
      title: xmlText(media.preview.title),
      description: xmlText(media.preview.description),
      thumbnail_loc: xmlText(publicUrl(media.poster.url, "thumbnail")),
      content_loc: xmlText(publicUrl(media.video.url, "video")),
      duration: media.durationSeconds,
      publication_date: xmlText(media.publishedAt),
    }],
  }));
  const paths = [
    "", "/games", "/games/public", "/games/free", "/seasons", "/rules", "/rules?game=werewolf",
    "/about", "/get-mcp", "/updates", "/terms", "/privacy",
    ...enabledGameKinds().map((kind) => `/games/type/${kind}`),
    ...getAllPosts().map((post) => `/updates/${encodeURIComponent(post.slug)}`),
    ...seasons.flatMap((slug: string) => [`/seasons?season=${slug}`, `/games/season/${slug}`]),
  ];
  const entries = [...new Set(paths)].map((path) => ({ url: `${ORIGIN}${path}` }));
  const uniqueEntries = new Map(entries.map((entry) => [entry.url, entry]));
  for (const entry of trailerEntries) uniqueEntries.set(entry.url, entry);
  return [...uniqueEntries.values()];
}
