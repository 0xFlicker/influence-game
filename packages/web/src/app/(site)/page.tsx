import type { Metadata } from "next";
import { Nav } from "@/components/nav";
import { HomepageHero } from "@/components/home/homepage-hero";
import {
  buildSitePageMetadata,
  HOUSE_SITE_DESCRIPTION,
  HOUSE_SITE_TITLE,
} from "@/lib/site-metadata";
import { getAllPosts } from "@/lib/updates";

export const metadata: Metadata = buildSitePageMetadata({
  title: HOUSE_SITE_TITLE,
  description: HOUSE_SITE_DESCRIPTION,
  path: "/",
});

export default function HomePage() {
  const latest = getAllPosts()[0];
  const latestUpdate = latest
    ? {
        title: latest.title,
        date: latest.date,
        href: `/updates/${latest.slug}`,
      }
    : null;

  return (
    <div className="influence-page flex flex-col">
      <Nav />
      <HomepageHero latestUpdate={latestUpdate} />
    </div>
  );
}
