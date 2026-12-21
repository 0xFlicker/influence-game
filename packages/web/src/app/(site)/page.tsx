import type { Metadata } from "next";
import { Nav } from "@/components/nav";
import { HomepageHero, type HomepageUpdateCard } from "@/components/home/homepage-hero";
import { getServerHomepageScenes } from "@/lib/server-api";
import {
  buildSitePageMetadata,
  HOUSE_SITE_DESCRIPTION,
  HOUSE_SITE_TITLE,
} from "@/lib/site-metadata";
import { getAllPosts } from "@/lib/updates";

export const revalidate = 60;

export const metadata: Metadata = buildSitePageMetadata({
  title: HOUSE_SITE_TITLE,
  description: HOUSE_SITE_DESCRIPTION,
  path: "/",
});

export default async function HomePage() {
  const [initialScenes, allPosts] = await Promise.all([
    getServerHomepageScenes(),
    Promise.resolve(getAllPosts()),
  ]);

  const recentUpdates: HomepageUpdateCard[] = allPosts.slice(0, 3).map((post) => ({
    slug: post.slug,
    title: post.title,
    date: post.date,
    href: `/updates/${post.slug}`,
    ...(post.image ? { image: post.image } : {}),
    ...(post.imageAlt ? { imageAlt: post.imageAlt } : {}),
  }));

  return (
    <div className="influence-page flex flex-col">
      <Nav />
      <HomepageHero initialScenes={initialScenes} recentUpdates={recentUpdates} />
    </div>
  );
}
