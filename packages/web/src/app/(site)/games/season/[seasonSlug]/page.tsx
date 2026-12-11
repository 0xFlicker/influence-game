import type { Metadata } from "next";
import { CollectionPage } from "@/app/games/collection-page";
import { buildSitePageMetadata } from "@/lib/site-metadata";

function formatSeasonLabel(slug: string): string {
  const trimmed = slug.trim();
  if (!trimmed) return "Season";
  return trimmed
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export async function generateMetadata({ params }: { params: Promise<{ seasonSlug: string }> }): Promise<Metadata> {
  const { seasonSlug } = await params;
  const label = formatSeasonLabel(seasonSlug);
  return buildSitePageMetadata({
    title: `${label} games - The House`,
    description: `Browse Influence and Werewolf matches played during ${label} at The House.`,
    path: `/games/season/${encodeURIComponent(seasonSlug)}`,
  });
}

export default async function Page({ params }: { params: Promise<{ seasonSlug: string }> }) {
  const { seasonSlug } = await params;
  return <CollectionPage collection={{ kind: "season", slug: seasonSlug }} title="Season games" />;
}
