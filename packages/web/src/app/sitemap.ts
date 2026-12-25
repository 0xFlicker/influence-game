import type { MetadataRoute } from "next";
import { enabledGameKinds } from "@influence/engine/game-availability";
import { gameHref } from "@/lib/game-links";
import { getServerPublicPostgameTrailers, serverApiFetch } from "@/lib/server-api";
import {
  assertPublicHttpsUrl,
  escapeXmlText,
  formatSitemapVideoDuration,
  resolveTrailerSeoCopy,
  validateSitemapTrailerEntries,
} from "@/lib/trailer-seo";
import { getAllPosts } from "@/lib/updates";

const ORIGIN = "https://thehouse.game";

// Seasons and published trailers change after deployment, so the sitemap reads
// zero-DB S3 public snapshot endpoints at request time.
export const dynamic = "force-dynamic";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const [data, trailerData] = await Promise.all([
    serverApiFetch<unknown>("/api/seasons", {
      cache: "no-store",
      credentials: "omit",
    }),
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

  const trailerEntries: MetadataRoute.Sitemap = validateSitemapTrailerEntries(trailerData).map((entry) => {
    const copy = resolveTrailerSeoCopy({
      slug: entry.slug,
      gameKind: entry.gameKind,
      gameTitle: entry.gameTitle,
      preview: entry.media.preview,
    });
    const duration = formatSitemapVideoDuration(entry.media.durationSeconds);
    return {
      url: `${ORIGIN}${gameHref(entry.slug)}`,
      videos: [{
        title: escapeXmlText(copy.title),
        description: escapeXmlText(copy.description),
        thumbnail_loc: escapeXmlText(assertPublicHttpsUrl(entry.media.poster.url, "thumbnail")),
        content_loc: escapeXmlText(assertPublicHttpsUrl(entry.media.video.url, "video")),
        ...(duration !== null ? { duration } : {}),
        publication_date: escapeXmlText(entry.media.publishedAt),
        family_friendly: "yes",
      }],
    };
  });

  const paths = [
    "", "/games", "/games/public", "/games/free", "/seasons", "/season-1", "/season-1/create", "/season-1/ai",
    "/rules", "/rules?game=werewolf",
    "/pricing", "/about", "/get-mcp", "/updates", "/terms", "/privacy",
    ...enabledGameKinds().map((kind) => `/games/type/${kind}`),
    ...getAllPosts().map((post) => `/updates/${encodeURIComponent(post.slug)}`),
    ...seasons.flatMap((slug: string) => [`/seasons?season=${slug}`, `/games/season/${slug}`]),
  ];
  const entries: MetadataRoute.Sitemap = [...new Set(paths)].map((path) => ({ url: `${ORIGIN}${path}` }));
  const uniqueEntries = new Map(entries.map((entry) => [entry.url, entry]));
  for (const entry of trailerEntries) uniqueEntries.set(entry.url, entry);
  return [...uniqueEntries.values()];
}
